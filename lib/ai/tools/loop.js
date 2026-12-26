"use strict";
/**
 * 有界 Tool Calling 循环控制器。
 *
 * 特点：
 * - 完全不依赖 Koishi，只依赖抽象的 `caller(ChatRequest) => Promise<ChatResult>`；
 * - 支持单轮并行多个 tool_calls；
 * - 硬边界：最大轮次（默认 3）、总超时 deadline（默认 12 秒）、单工具超时；
 * - 累加多轮 token usage，方便监控统计；
 * - 达到上限或超时后，若有工具结果，自动带已有结果做一次无工具收尾回复。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.runToolLoop = runToolLoop;
const types_1 = require("./types");
function mergeUsage(acc, raw) {
    if (!raw || typeof raw !== 'object')
        return;
    const prompt = Number(raw.prompt_tokens ?? raw.promptTokenCount ?? 0) || 0;
    const completion = Number(raw.completion_tokens ?? raw.candidatesTokenCount ?? 0) || 0;
    const total = Number(raw.total_tokens ?? raw.totalTokenCount ?? (prompt + completion)) || 0;
    const cache = Number(raw.prompt_cache_hit_tokens
        ?? raw.prompt_tokens_details?.cached_tokens
        ?? raw.cachedContentTokenCount
        ?? 0) || 0;
    const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens
        ?? raw.thoughtsTokenCount
        ?? 0) || 0;
    acc.prompt_tokens += prompt;
    acc.completion_tokens += completion;
    acc.total_tokens += total;
    if (cache > 0)
        acc.cache_tokens = (acc.cache_tokens || 0) + cache;
    if (reasoning > 0)
        acc.reasoning_tokens = (acc.reasoning_tokens || 0) + reasoning;
}
function parseToolArgs(raw) {
    if (!raw || !raw.trim())
        return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
    }
    catch {
        return { raw };
    }
}
async function runSingleTool(tool, call, round, remainingMs, options) {
    const startedAt = Date.now();
    const args = parseToolArgs(call.arguments);
    if (!tool) {
        const content = JSON.stringify({ ok: false, error: `未知工具: ${call.name}` });
        const trace = {
            round,
            id: call.id,
            name: call.name,
            args,
            ok: false,
            durationMs: 0,
            resultChars: content.length,
            error: 'unknown-tool',
        };
        options.onToolExecuted?.(trace);
        return { content, trace };
    }
    const timeoutMs = Math.max(800, Math.min(tool.timeoutMs ?? 8000, Math.max(800, remainingMs)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const output = await Promise.race([
            tool.execute(args, { ...(options.context || {}), signal: controller.signal }),
            new Promise((_, reject) => {
                controller.signal.addEventListener('abort', () => reject(new Error('tool-timeout')), { once: true });
            }),
        ]);
        const text = String(output ?? '').trim() || '(工具返回空内容)';
        const trace = {
            round,
            id: call.id,
            name: call.name,
            args,
            ok: true,
            durationMs: Date.now() - startedAt,
            resultChars: text.length,
            resultSnippet: text.slice(0, 260),
        };
        options.onToolExecuted?.(trace);
        return { content: text, trace };
    }
    catch (error) {
        const errText = controller.signal.aborted
            ? `工具执行超时（>${timeoutMs}ms）`
            : String(error?.message || error || 'tool-error');
        const content = JSON.stringify({ ok: false, error: errText });
        const trace = {
            round,
            id: call.id,
            name: call.name,
            args,
            ok: false,
            durationMs: Date.now() - startedAt,
            resultChars: content.length,
            error: errText,
        };
        options.onToolExecuted?.(trace);
        return { content, trace };
    }
    finally {
        clearTimeout(timer);
    }
}
async function runToolLoop(caller, options) {
    const maxRounds = Math.max(1, Math.min(6, Number(options.maxRounds ?? 3)));
    const deadlineMs = Math.max(2000, Math.min(60000, Number(options.deadlineMs ?? 12000)));
    const startedAt = Date.now();
    const toolMap = new Map();
    for (const t of options.tools)
        toolMap.set(t.name, t);
    const schemas = (0, types_1.toToolSchemas)(options.tools);
    const messages = [
        { role: 'user', content: options.user, images: options.images },
    ];
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const traces = [];
    let rounds = 0;
    let degradedFromTools = false;
    let degradedToText = false;
    let timedOut = false;
    for (let round = 1; round <= maxRounds; round += 1) {
        rounds = round;
        const elapsed = Date.now() - startedAt;
        const remaining = deadlineMs - elapsed;
        if (round > 1 && remaining <= 1200) {
            timedOut = true;
            break;
        }
        const res = await caller({
            system: options.system,
            user: options.user,
            messages,
            images: round === 1 ? options.images : undefined,
            tools: schemas.length ? schemas : undefined,
            toolChoice: schemas.length ? (options.toolChoice ?? 'auto') : undefined,
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            model: options.model,
            disableThinking: options.disableThinking,
        });
        mergeUsage(usage, res.usage);
        if (res.degradedFromTools)
            degradedFromTools = true;
        if (res.degradedToText)
            degradedToText = true;
        if (!res.ok) {
            return {
                ok: false,
                error: res.error,
                status: res.status,
                usage,
                rounds,
                traces,
                degradedFromTools,
                degradedToText,
            };
        }
        const calls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
        if (!calls.length) {
            return {
                ok: true,
                text: res.text || '',
                status: res.status,
                finishReason: res.finishReason,
                usage,
                rounds,
                traces,
                degradedFromTools,
                degradedToText,
            };
        }
        // 记录模型本轮发出的 tool_calls
        messages.push({
            role: 'assistant',
            content: res.text || null,
            tool_calls: calls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: c.arguments },
            })),
        });
        const toolRemaining = Math.max(1000, deadlineMs - (Date.now() - startedAt));
        const executed = await Promise.all(calls.map((call) => runSingleTool(toolMap.get(call.name), call, round, toolRemaining, options)));
        for (let i = 0; i < calls.length; i += 1) {
            traces.push(executed[i].trace);
            messages.push({
                role: 'tool',
                tool_call_id: calls[i].id,
                name: calls[i].name,
                content: executed[i].content,
            });
        }
        // 终结型工具优化：本轮全部为 terminal 工具且全部业务成功时直接结束循环，0 额外 LLM 往返
        const allTerminal = calls.length > 0 && calls.every((c) => toolMap.get(c.name)?.terminal === true);
        const anyFailed = executed.some((item) => {
            if (!item.trace.ok)
                return true;
            const s = String(item.content || '').trim();
            if (s.startsWith('{') && /^\{\s*"ok"\s*:\s*false\b/.test(s))
                return true;
            return false;
        });
        if (allTerminal && !anyFailed) {
            return {
                ok: true,
                text: '',
                status: res.status,
                finishReason: res.finishReason,
                usage,
                rounds,
                traces,
                degradedFromTools,
                degradedToText,
                terminatedByTool: true,
            };
        }
        if (Date.now() - startedAt >= deadlineMs) {
            timedOut = true;
            break;
        }
    }
    // 达到最大轮次或超时后，带已有工具结果做一次无工具收尾
    if (options.finalizeOnLimit !== false) {
        messages.push({
            role: 'user',
            content: '工具调用已达上限，请直接根据目前已经拿到的工具结果给出最终回复；没有查到的内容直接说明，不要编造。',
        });
        const finalRes = await caller({
            system: options.system,
            user: options.user,
            messages,
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            model: options.model,
            disableThinking: options.disableThinking,
        });
        mergeUsage(usage, finalRes.usage);
        if (finalRes.ok) {
            return {
                ok: true,
                text: finalRes.text || '',
                status: finalRes.status,
                finishReason: finalRes.finishReason,
                usage,
                rounds: rounds + 1,
                traces,
                degradedFromTools,
                degradedToText,
                timedOut,
            };
        }
        return {
            ok: false,
            error: finalRes.error,
            status: finalRes.status,
            usage,
            rounds: rounds + 1,
            traces,
            degradedFromTools,
            degradedToText,
            timedOut,
        };
    }
    return {
        ok: false,
        error: timedOut ? '工具调用超时' : '达到最大工具调用轮次',
        usage,
        rounds,
        traces,
        degradedFromTools,
        degradedToText,
        timedOut,
    };
}
