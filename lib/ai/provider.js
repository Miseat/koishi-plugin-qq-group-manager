"use strict";
/**
 * 模型调用层：OpenAI 兼容接口 与 Gemini 原生接口。
 *
 * 与旧实现的区别：
 * - 统一一次请求接口，支持 system/user 分开；
 * - 带图片时如果服务端返回 4xx（多数是模型不支持图片），自动降级为纯文本重试一次；
 * - 网络瞬断 / 双栈 IPv6 超时自动退避重试并兜底强制 IPv4；
 * - 输出统一清洗（去代码块 / 去前后空白），不在这里做长度截断。
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ChatProvider = void 0;
const node_http_1 = __importDefault(require("node:http"));
const node_https_1 = __importDefault(require("node:https"));
const RETRYABLE_HTTP_STATUS = new Set([502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set([
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
]);
function extractNetworkErrorCodes(err) {
    const codes = [];
    const seen = new Set();
    const walk = (node) => {
        if (!node || typeof node !== 'object' || seen.has(node))
            return;
        seen.add(node);
        if (typeof node.code === 'string' && node.code)
            codes.push(node.code);
        if (Array.isArray(node.errors)) {
            for (const item of node.errors)
                walk(item);
        }
        if (node.cause)
            walk(node.cause);
    };
    walk(err);
    return Array.from(new Set(codes));
}
function isRetryableNetworkError(err) {
    if (!err || err?.name === 'AbortError')
        return false;
    const codes = extractNetworkErrorCodes(err);
    if (codes.some((code) => RETRYABLE_NETWORK_CODES.has(code)))
        return true;
    if (err?.name === 'TypeError' && /fetch failed/i.test(String(err?.message || '')))
        return true;
    return false;
}
function hasEnvProxy() {
    if (process.env.NODE_USE_ENV_PROXY !== '1')
        return false;
    return Boolean(String(process.env.HTTPS_PROXY || '').trim()
        || String(process.env.HTTP_PROXY || '').trim()
        || String(process.env.https_proxy || '').trim()
        || String(process.env.http_proxy || '').trim());
}
function isNativeFetch() {
    if (typeof globalThis.fetch !== 'function')
        return false;
    try {
        return Function.prototype.toString.call(globalThis.fetch).includes('[native code]');
    }
    catch {
        return false;
    }
}
function requestJsonViaIpv4(url, headers, body, timeoutMs) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch (err) {
            reject(err);
            return;
        }
        const transport = parsed.protocol === 'http:' ? node_http_1.default : node_https_1.default;
        let settled = false;
        let hardTimer = null;
        const finish = (fn) => {
            if (settled)
                return;
            settled = true;
            if (hardTimer)
                clearTimeout(hardTimer);
            fn();
        };
        const req = transport.request(parsed, {
            method: 'POST',
            family: 4,
            headers: {
                ...headers,
                'Content-Length': String(Buffer.byteLength(body, 'utf8')),
            },
            timeout: timeoutMs,
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let payload = {};
                try {
                    payload = text ? JSON.parse(text) : {};
                }
                catch {
                    payload = {};
                }
                const status = Number(res.statusCode || 0);
                finish(() => resolve({
                    ok: status >= 200 && status < 300,
                    status,
                    statusText: String(res.statusMessage || ''),
                    payload,
                }));
            });
            res.on('error', (err) => finish(() => reject(err)));
        });
        hardTimer = setTimeout(() => {
            const err = new Error('IPv4 request timeout');
            err.name = 'AbortError';
            err.code = 'ETIMEDOUT';
            req.destroy(err);
        }, Math.max(200, timeoutMs));
        req.on('timeout', () => {
            const err = new Error('IPv4 socket timeout');
            err.code = 'ETIMEDOUT';
            req.destroy(err);
        });
        req.on('error', (err) => finish(() => reject(err)));
        req.write(body);
        req.end();
    });
}
function sleep(ms) {
    if (ms <= 0)
        return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function stripFence(text) {
    return String(text || '')
        .replace(/^\s*```[a-zA-Z0-9_-]*\s*\n?/, '')
        .replace(/\n?\s*```\s*$/, '')
        .trim();
}
class ChatProvider {
    config;
    logger;
    options;
    /** 一旦确认当前模型不支持图片，后续直接跳过图片，避免每次都白跑一次 400 */
    visionUnsupported = false;
    /** 一旦确认当前模型不支持 tools/function calling，后续自动降级普通对话 */
    toolsUnsupported = false;
    /** 推理模型如果在小预算下被截断，记住一个更大的下限，后续不再重复踩坑 */
    minMaxTokens = 0;
    /** 不接受 `thinking: { type: 'disabled' }` 参数的 `base|model` 集合，探测一次后自动省略 */
    thinkingUnsupportedModels = new Set();
    constructor(config, logger, options = {}) {
        this.config = config;
        this.logger = logger;
        this.options = options;
    }
    async postJson(url, headers, body, timeoutMs) {
        const delays = Array.isArray(this.options.retryDelaysMs) ? this.options.retryDelaysMs : [300, 800];
        const maxRetries = delays.length;
        const deadline = Date.now() + Math.max(500, timeoutMs);
        const bodyText = JSON.stringify(body);
        const canFallbackIpv4 = !hasEnvProxy() && (Boolean(this.options.ipv4Request) || isNativeFetch());
        const ipv4Fn = this.options.ipv4Request ?? requestJsonViaIpv4;
        let retries = 0;
        let useIpv4 = false;
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            const remaining = deadline - Date.now();
            if (attempt > 0 && remaining <= 1000) {
                return { transportOk: false, error: '请求超时', retries };
            }
            const controller = new AbortController();
            const attemptTimeout = Math.max(200, remaining);
            const timer = setTimeout(() => controller.abort(), attemptTimeout);
            try {
                let res;
                if (useIpv4) {
                    res = await ipv4Fn(url, headers, bodyText, attemptTimeout);
                }
                else {
                    const response = await fetch(url, {
                        method: 'POST',
                        headers,
                        body: bodyText,
                        signal: controller.signal,
                    });
                    const payload = await response.json().catch(() => ({}));
                    res = {
                        ok: response.ok,
                        status: response.status,
                        statusText: response.statusText,
                        payload,
                    };
                }
                if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < maxRetries && (deadline - Date.now()) > 1000) {
                    retries = attempt + 1;
                    const wait = Math.min(delays[attempt] ?? 300, Math.max(0, deadline - Date.now() - 500));
                    await sleep(wait);
                    continue;
                }
                if (retries > 0 && res.ok) {
                    this.logger?.info?.(`[ai] 请求经第 ${retries} 次重试恢复${useIpv4 ? '（IPv4 兜底）' : ''}`);
                }
                return {
                    transportOk: true,
                    httpOk: res.ok,
                    status: res.status,
                    statusText: res.statusText,
                    payload: res.payload,
                    retries,
                };
            }
            catch (error) {
                if (error?.name === 'AbortError') {
                    return { transportOk: false, error: '请求超时', retries };
                }
                const codes = extractNetworkErrorCodes(error);
                const detail = codes.length
                    ? `${String(error?.message || error)} (${codes.join(',')})`
                    : String(error?.message || error);
                if (isRetryableNetworkError(error) && attempt < maxRetries && (deadline - Date.now()) > 1000) {
                    retries = attempt + 1;
                    if (canFallbackIpv4)
                        useIpv4 = true;
                    const wait = Math.min(delays[attempt] ?? 300, Math.max(0, deadline - Date.now() - 500));
                    await sleep(wait);
                    continue;
                }
                return { transportOk: false, error: `请求失败: ${detail}`, retries };
            }
            finally {
                clearTimeout(timer);
            }
        }
        return { transportOk: false, error: '请求失败: 重试耗尽', retries };
    }
    get apiKey() {
        return String(this.config.aiApiKey ?? '').trim();
    }
    get model() {
        return String(this.config.aiModel ?? '').trim();
    }
    get timeoutMs() {
        const seconds = Number(this.config.aiRequestTimeoutSeconds ?? 20);
        return Math.max(5, Math.min(120, Number.isFinite(seconds) ? seconds : 20)) * 1000;
    }
    async chat(request) {
        if (!this.apiKey)
            return { ok: false, error: 'AI 未配置 apiKey' };
        if (!this.model && !String(request.model || '').trim())
            return { ok: false, error: 'AI 未配置 model' };
        const provider = String(this.config.aiProvider ?? 'openai-compatible');
        const requested = (request.images ?? []).filter((item) => /^data:image\//i.test(item) || /^https?:\/\//i.test(item));
        const images = this.visionUnsupported ? [] : requested;
        const useTools = !this.toolsUnsupported && Array.isArray(request.tools) && request.tools.length > 0;
        const effectiveReq = useTools
            ? request
            : { ...request, tools: undefined, toolChoice: undefined };
        let result = provider === 'gemini'
            ? await this.callGemini(effectiveReq, images)
            : await this.callOpenAi(effectiveReq, images);
        if (result.ok) {
            return {
                ...result,
                text: result.text ? stripFence(result.text) : '',
                degradedFromTools: !useTools && Array.isArray(request.tools) && request.tools.length > 0 ? true : undefined,
            };
        }
        // 工具调用被拒绝时，自动降级为无 tools 重试一次
        if (useTools) {
            const errorText = String(result.error || '');
            const toolRejected = (result.status === 400 || result.status === 422 || result.status === 501)
                && /tool|function|unsupported|not support|invalid.*param|unknown field/i.test(errorText);
            if (toolRejected) {
                this.toolsUnsupported = true;
                this.logger?.warn?.(`[ai] 当前模型不支持 tools(${result.status ?? '?'})，后续自动降级普通对话: ${errorText}`);
                const noToolReq = {
                    ...request,
                    tools: undefined,
                    toolChoice: undefined,
                    messages: undefined,
                };
                const fallback = provider === 'gemini'
                    ? await this.callGemini(noToolReq, images)
                    : await this.callOpenAi(noToolReq, images);
                if (fallback.ok) {
                    return {
                        ...fallback,
                        text: fallback.text ? stripFence(fallback.text) : '',
                        degradedFromTools: true,
                    };
                }
                result = fallback;
            }
        }
        if (images.length) {
            const errorText = String(result.error || '');
            const rejected = result.status === 400
                || result.status === 422
                || /image|vision|multimodal/i.test(errorText);
            if (rejected) {
                // 「格式不对」和「模型不支持视觉」是两件事，必须分开处理。
                // 前者只跳过这一次，后者才记进 visionUnsupported。
                const formatProblem = /unsupported image|invalid image|image format|must be|one of the following formats|too large|dimension/i.test(errorText);
                if (!formatProblem) {
                    this.visionUnsupported = true;
                    this.logger?.warn?.(`[ai] 模型不支持图片(${result.status ?? '?'})，后续自动跳过图片: ${errorText}`);
                }
                else {
                    this.logger?.warn?.(`[ai] 本次图片格式不被接受(${result.status ?? '?'})，仅跳过本次，不影响后续: ${errorText}`);
                }
                const fallback = provider === 'gemini'
                    ? await this.callGemini(effectiveReq, [])
                    : await this.callOpenAi(effectiveReq, []);
                if (fallback.ok)
                    return { ...fallback, text: fallback.text ? stripFence(fallback.text) : '', degradedToText: true };
                return fallback;
            }
        }
        return result;
    }
    buildOpenAiMessages(request, images) {
        const out = [];
        if (request.system)
            out.push({ role: 'system', content: request.system });
        if (Array.isArray(request.messages) && request.messages.length > 0) {
            let attachedImages = false;
            for (const msg of request.messages) {
                if (msg.role === 'system')
                    continue;
                if (msg.role === 'user') {
                    const msgImages = !attachedImages
                        ? (msg.images?.length ? (this.visionUnsupported ? [] : msg.images) : images)
                        : [];
                    if (msgImages.length) {
                        attachedImages = true;
                        const parts = [{ type: 'text', text: String(msg.content || '') }];
                        for (const url of msgImages)
                            parts.push({ type: 'image_url', image_url: { url } });
                        out.push({ role: 'user', content: parts });
                    }
                    else {
                        out.push({ role: 'user', content: String(msg.content || '') });
                    }
                    continue;
                }
                if (msg.role === 'assistant') {
                    const item = { role: 'assistant', content: msg.content ?? null };
                    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length)
                        item.tool_calls = msg.tool_calls;
                    out.push(item);
                    continue;
                }
                if (msg.role === 'tool') {
                    out.push({
                        role: 'tool',
                        tool_call_id: msg.tool_call_id || '',
                        content: String(msg.content || ''),
                    });
                }
            }
            return out;
        }
        const content = [{ type: 'text', text: request.user }];
        for (const url of images)
            content.push({ type: 'image_url', image_url: { url } });
        out.push({ role: 'user', content: images.length ? content : request.user });
        return out;
    }
    async callOpenAi(request, images, options = {}) {
        const base = String(this.config.aiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
        const model = String(request.model || this.model).trim();
        const modelKey = `${base}|${model}`;
        const maxTokens = Math.max(options.maxTokens ?? request.maxTokens ?? this.config.aiMaxOutputTokens ?? 400, this.minMaxTokens);
        const body = {
            model,
            temperature: request.temperature ?? this.config.aiTemperature ?? 0.8,
            max_tokens: maxTokens,
            messages: this.buildOpenAiMessages(request, images),
        };
        const sentThinking = Boolean(request.disableThinking
            && !options.withoutThinkingControl
            && !this.thinkingUnsupportedModels.has(modelKey));
        if (sentThinking) {
            body.thinking = { type: 'disabled' };
        }
        if (Array.isArray(request.tools) && request.tools.length) {
            body.tools = request.tools;
            if (request.toolChoice)
                body.tool_choice = request.toolChoice;
        }
        const res = await this.postJson(`${base}/chat/completions`, {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
        }, body, request.timeoutMs ?? this.timeoutMs);
        if (!res.transportOk) {
            return { ok: false, error: res.error, retries: res.retries };
        }
        const { payload, status, statusText, httpOk, retries } = res;
        if (!httpOk) {
            const errMsg = payload?.error?.message || statusText || `HTTP ${status}`;
            if (sentThinking
                && (status === 400 || status === 422)
                && /thinking|reasoning|unknown|unrecognized|invalid|unsupported|extra/i.test(String(errMsg))) {
                this.thinkingUnsupportedModels.add(modelKey);
                this.logger?.info?.(`[ai] 模型 ${model} 不支持 thinking 开关(${status})，后续自动省略`);
                const inner = await this.callOpenAi(request, images, { ...options, withoutThinkingControl: true });
                return { ...inner, retries: retries + (inner.retries ?? 0) };
            }
            return {
                ok: false,
                status,
                error: errMsg,
                retries,
            };
        }
        const message = payload?.choices?.[0]?.message || {};
        const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        const toolCalls = rawCalls
            .map((item, idx) => ({
            id: String(item?.id || `call_${idx + 1}`),
            name: String(item?.function?.name || ''),
            arguments: typeof item?.function?.arguments === 'string'
                ? item.function.arguments
                : JSON.stringify(item?.function?.arguments ?? {}),
        }))
            .filter((item) => Boolean(item.name));
        const raw = message.content;
        let text = '';
        if (typeof raw === 'string') {
            text = raw;
        }
        else if (Array.isArray(raw)) {
            text = raw.map((item) => item?.text || '').join('');
        }
        if (toolCalls.length) {
            return {
                ok: true,
                text,
                toolCalls,
                status,
                usage: payload?.usage,
                finishReason: payload?.choices?.[0]?.finish_reason || 'tool_calls',
                retries,
            };
        }
        if (!text.trim()) {
            const finish = payload?.choices?.[0]?.finish_reason;
            // 推理模型会把 token 先花在 reasoning 上：预算太小会正文为空、finish=length。
            // 这里自动放大预算重试一次，避免"该回的不回"。
            if (finish === 'length' && !options.retried) {
                const bigger = Math.max(1600, maxTokens * 3);
                this.logger?.warn?.(`[ai] 输出被截断(finish=length, max_tokens=${maxTokens})，用 ${bigger} 重试一次`);
                const retried = await this.callOpenAi(request, images, { maxTokens: bigger, retried: true });
                if (retried.ok)
                    this.minMaxTokens = Math.max(this.minMaxTokens, bigger);
                return { ...retried, retries: retries + (retried.retries ?? 0) };
            }
            // 兼容：把 reasoning_content 里的 JSON 捞出来（主要给 two-stage 判定用）
            const reasoning = String(message.reasoning_content || '');
            const jsonLike = reasoning.match(/\{[\s\S]*\}/);
            if (jsonLike)
                text = jsonLike[0];
        }
        if (!text.trim()) {
            return {
                ok: false,
                status,
                error: `模型返回空内容(finish=${payload?.choices?.[0]?.finish_reason || 'unknown'})`,
                retries,
            };
        }
        return {
            ok: true,
            text,
            status,
            usage: payload?.usage,
            finishReason: payload?.choices?.[0]?.finish_reason,
            retries,
        };
    }
    buildGeminiContents(request, images) {
        if (Array.isArray(request.messages) && request.messages.length > 0) {
            const contents = [];
            let attachedImages = false;
            for (const msg of request.messages) {
                if (msg.role === 'system')
                    continue;
                if (msg.role === 'user') {
                    const parts = [{ text: String(msg.content || '') }];
                    const msgImages = !attachedImages
                        ? (msg.images?.length ? (this.visionUnsupported ? [] : msg.images) : images)
                        : [];
                    if (msgImages.length) {
                        attachedImages = true;
                        for (const url of msgImages) {
                            const match = /^data:(image\/[^;]+);base64,(.*)$/i.exec(url);
                            if (match)
                                parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
                        }
                    }
                    contents.push({ role: 'user', parts });
                    continue;
                }
                if (msg.role === 'assistant') {
                    const parts = [];
                    if (msg.content)
                        parts.push({ text: msg.content });
                    if (Array.isArray(msg.tool_calls)) {
                        for (const call of msg.tool_calls) {
                            let args = {};
                            try {
                                args = JSON.parse(call.function.arguments || '{}');
                            }
                            catch {
                                args = {};
                            }
                            parts.push({ functionCall: { name: call.function.name, args } });
                        }
                    }
                    if (parts.length)
                        contents.push({ role: 'model', parts });
                    continue;
                }
                if (msg.role === 'tool') {
                    contents.push({
                        role: 'user',
                        parts: [{
                                functionResponse: {
                                    name: msg.name || 'tool',
                                    response: { result: String(msg.content || '') },
                                },
                            }],
                    });
                }
            }
            return contents;
        }
        const parts = [{ text: request.user }];
        for (const url of images) {
            const match = /^data:(image\/[^;]+);base64,(.*)$/i.exec(url);
            if (match)
                parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
        }
        return [{ role: 'user', parts }];
    }
    async callGemini(request, images) {
        const rawBase = String(this.config.aiBaseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
        const base = /\/v\d/i.test(rawBase) ? rawBase : `${rawBase}/v1beta`;
        const model = String(request.model || this.model).trim();
        const endpoint = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
        const body = {
            systemInstruction: { parts: [{ text: request.system }] },
            contents: this.buildGeminiContents(request, images),
            generationConfig: {
                temperature: request.temperature ?? this.config.aiTemperature ?? 0.8,
                maxOutputTokens: request.maxTokens ?? this.config.aiMaxOutputTokens ?? 400,
            },
        };
        if (Array.isArray(request.tools) && request.tools.length) {
            body.tools = [{
                    functionDeclarations: request.tools.map((t) => ({
                        name: t.function.name,
                        description: t.function.description,
                        parameters: t.function.parameters,
                    })),
                }];
        }
        const res = await this.postJson(endpoint, { 'Content-Type': 'application/json' }, body, request.timeoutMs ?? this.timeoutMs);
        if (!res.transportOk) {
            return { ok: false, error: res.error, retries: res.retries };
        }
        const { payload, status, statusText, httpOk, retries } = res;
        if (!httpOk) {
            return {
                ok: false,
                status,
                error: payload?.error?.message || statusText || `HTTP ${status}`,
                retries,
            };
        }
        const parts = payload?.candidates?.[0]?.content?.parts ?? [];
        const toolCalls = [];
        let text = '';
        parts.forEach((item, idx) => {
            if (item?.text)
                text += item.text;
            if (item?.functionCall?.name) {
                toolCalls.push({
                    id: `gemini_call_${idx + 1}`,
                    name: String(item.functionCall.name),
                    arguments: JSON.stringify(item.functionCall.args ?? {}),
                });
            }
        });
        if (toolCalls.length) {
            return {
                ok: true,
                text: text.trim(),
                toolCalls,
                status,
                usage: payload?.usageMetadata,
                finishReason: payload?.candidates?.[0]?.finishReason || 'tool_calls',
                retries,
            };
        }
        if (!text.trim())
            return { ok: false, status, error: 'Gemini 返回空内容', retries };
        return {
            ok: true,
            text: text.trim(),
            status,
            usage: payload?.usageMetadata,
            finishReason: payload?.candidates?.[0]?.finishReason,
            retries,
        };
    }
}
exports.ChatProvider = ChatProvider;
