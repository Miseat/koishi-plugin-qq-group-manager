"use strict";
/**
 * Agentic Memory 只读检索工具集（零 Koishi 依赖）。
 *
 * 把「何时取用记忆、取哪段历史、查谁的风险记录」交给模型通过 Tool Calling 自主决策，
 * 替代过去把全量记忆单方面硬塞进 prompt 的做法。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.extractTopicCandidate = extractTopicCandidate;
exports.selectThinBaselineMemories = selectThinBaselineMemories;
exports.createAgentMemoryTools = createAgentMemoryTools;
const builtin_store_1 = require("../agent/builtin-store");
const risk_feedback_1 = require("../agent/risk-feedback");
const learn_1 = require("../learn");
const memory_1 = require("../memory");
function formatTime(ts) {
    if (!ts)
        return '';
    try {
        return new Date(ts).toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            timeZone: 'Asia/Shanghai',
        });
    }
    catch {
        return new Date(ts).toISOString().slice(5, 16);
    }
}
/**
 * 轻量本地提取话题候选，用于驱动话题生命周期状态机（不额外调模型）。
 */
function extractTopicCandidate(text, poolTopic) {
    const clean = String(text || '').replace(/\[CQ:[^\]]+\]/g, '').trim();
    if (clean.length < 4)
        return null;
    if (/^([哈呵嘿嘻6\s~～!！?？.。]+|收到|好的|ok|okk|草|典|绷|笑死|确实|可以|行|嗯+|哦+)$/i.test(clean)) {
        return null;
    }
    const stopWords = new Set(['这个', '那个', '什么', '怎么', '为什么', '一下', '不是', '就是', '可以', '有没有', '大家', '今天', '明天', '昨天', '现在', '你们', '我们', '他们', '真的', '感觉', '觉得', '应该', '已经', '还是', '但是', '因为', '所以', '如果']);
    const tokens = [];
    for (const m of clean.match(/[a-zA-Z0-9_]{3,}/g) || []) {
        tokens.push(m.toLowerCase());
    }
    for (const seg of clean.match(/[\u4e00-\u9fa5]{2,8}/g) || []) {
        if (!stopWords.has(seg))
            tokens.push(seg);
    }
    const keywords = Array.from(new Set(tokens)).slice(0, 6);
    const topicName = poolTopic && poolTopic !== '杂聊' && poolTopic !== 'misc'
        ? String(poolTopic).trim()
        : (keywords[0] || '');
    if (!topicName || topicName.length < 2)
        return null;
    return {
        topicKey: topicName.toLowerCase(),
        name: topicName.slice(0, 32),
        keywords: keywords.length ? keywords : [topicName],
    };
}
/**
 * 薄常驻底色记忆：启用 Agentic Memory 时，仅常驻注入高价值/置顶/群规/误判反思条目，
 * 控制在约 220 字（≤150 tokens）以内，其余交给 `search_memory` 按需召回。
 */
function selectThinBaselineMemories(rawBlocks, options = {}) {
    const maxItems = Math.max(1, Math.min(5, Number(options.maxItems ?? 3)));
    const maxTotalChars = Math.max(80, Math.min(400, Number(options.maxTotalChars ?? 220)));
    const scored = [];
    rawBlocks.forEach((item, idx) => {
        const raw = String(item?.text || '');
        const body = (0, learn_1.memoryBlockBody)(raw).replace(/\s+/g, ' ').trim();
        if (!body)
            return;
        const cat = (0, learn_1.memoryBlockCategory)(raw);
        let priority = 0;
        // 防自我污染：人工录入与群规优先级永远高于反思记忆
        if (/手动|人工/.test(raw))
            priority = 100;
        else if (/群规|规定|置顶|固定/.test(raw) || cat === '群规')
            priority = 90;
        else if (/误判反思|误伤|禁止误判|对话纠错/.test(raw))
            priority = 65;
        else if (cat === '约定' || cat === '立场')
            priority = 40;
        if (priority > 0)
            scored.push({ body, priority, idx });
    });
    scored.sort((a, b) => b.priority - a.priority || b.idx - a.idx);
    const out = [];
    let chars = 0;
    for (const item of scored) {
        if (out.length >= maxItems)
            break;
        const clipped = item.body.length > 90 ? `${item.body.slice(0, 89)}…` : item.body;
        if (chars + clipped.length > maxTotalChars && out.length > 0)
            break;
        out.push(clipped);
        chars += clipped.length;
    }
    return out;
}
function createAgentMemoryTools(deps) {
    const nowFn = deps.now || Date.now;
    const searchMemoryTool = {
        name: 'search_memory',
        description: '按关键词或话题检索本群/全局长期记忆（包含群规、成员偏好、历史约定、误判反思经验）。日常闲聊无需调用；当问题涉及过去约定、群友背景、群规或需要核实旧事时调用。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '检索关键词或问题短语，如“开黑时间”“群规”“小明偏好”' },
                topic: { type: 'string', description: '可选话题或分类过滤，如“群规”“偏好”“约定”“误判反思”' },
                limit: { type: 'number', description: '最多返回条数（1-15，默认 6）' },
            },
            required: ['query'],
        },
        timeoutMs: 3000,
        async execute(args) {
            const query = String(args?.query || '').trim();
            const topic = String(args?.topic || '').trim();
            const limit = Math.max(1, Math.min(15, Number(args?.limit) || 6));
            if (!query && !topic) {
                return JSON.stringify({ ok: false, error: '请提供 query 或 topic' });
            }
            // 优先走 qqgm-sqlite 混合检索
            if (deps.qqgmDb?.memory && typeof deps.qqgmDb.memory.searchHybrid === 'function') {
                const items = deps.qqgmDb.memory.searchHybrid(deps.scope, query, {
                    topic,
                    limit,
                    includeGlobal: true,
                    now: nowFn(),
                });
                return JSON.stringify({
                    ok: true,
                    backend: 'sqlite-hybrid',
                    count: items.length,
                    items: items.map((it) => ({
                        category: it.category || '',
                        label: it.label || '',
                        content: String(it.content || '').slice(0, 200),
                        score: it.score,
                        time: formatTime(it.created_at),
                    })),
                });
            }
            // 降级：从 Memory.md 读取并用相同的 bigram 混合打分
            let rawText = '';
            if (typeof deps.readMemoryFile === 'function') {
                try {
                    rawText = String(await deps.readMemoryFile(deps.scope) || '');
                }
                catch {
                    rawText = '';
                }
            }
            const blocks = (0, memory_1.splitMemoryBlocks)(rawText);
            const scored = blocks
                .map((b) => {
                const body = (0, learn_1.memoryBlockBody)(b.text);
                const category = (0, learn_1.memoryBlockCategory)(b.text);
                const lex = query ? (0, builtin_store_1.hybridLexicalScore)(query, `${category} ${body}`) : 0.3;
                const topicScore = topic
                    ? (category.includes(topic) || body.includes(topic) ? 1 : 0)
                    : 0.2;
                const isManual = /手动|人工/.test(b.text);
                const isReflection = /反思|纠错|误判/.test(b.text);
                const mult = isManual ? 1.12 : (isReflection ? 0.72 : 1.0);
                const total = Number(((0.65 * lex + 0.35 * topicScore) * mult).toFixed(4));
                return {
                    category,
                    source: isManual ? 'manual' : (isReflection ? 'reflection' : 'auto'),
                    content: body.slice(0, 200),
                    score: total,
                };
            })
                .filter((x) => x.content && (!query || x.score >= 0.12))
                .sort((a, b) => b.score - a.score)
                .slice(0, limit);
            return JSON.stringify({
                ok: true,
                backend: 'markdown-hybrid',
                count: scored.length,
                items: scored,
            });
        },
    };
    const searchHistoryTool = {
        name: 'search_history',
        description: '检索本群已持久化的历史聊天记录（可按关键词或发送者 QQ 号查），返回带稳定序号 [seq=#N] 的消息片段。当用户追问“之前谁说过什么”“刚才那个链接/话”且不在当前上下文窗口内时调用。',
        parameters: {
            type: 'object',
            properties: {
                keyword: { type: 'string', description: '可选关键词，支持中文模糊匹配' },
                user_id: { type: 'string', description: '可选发送者 QQ 号' },
                limit: { type: 'number', description: '最多返回条数（1-20，默认 10）' },
            },
        },
        timeoutMs: 3000,
        async execute(args) {
            const keyword = String(args?.keyword || '').trim();
            const userId = String(args?.user_id || '').trim();
            const limit = Math.max(1, Math.min(20, Number(args?.limit) || 10));
            let rows = [];
            if (deps.agentStore && typeof deps.agentStore.searchMessages === 'function') {
                rows = deps.agentStore.searchMessages({
                    groupId: deps.groupId,
                    userId,
                    keyword,
                    limit,
                    now: nowFn(),
                });
            }
            if (!rows.length && Array.isArray(deps.recentRecords) && deps.recentRecords.length) {
                rows = deps.recentRecords
                    .filter((r) => (!userId || String(r.userId || '') === userId))
                    .map((r, idx) => ({
                    seq: idx + 1,
                    message_id: String(r.id || ''),
                    user_id: String(r.userId || ''),
                    user_name: String(r.name || ''),
                    content: String(r.text || ''),
                    created_at: Number(r.at || 0),
                    score: keyword ? (0, builtin_store_1.hybridLexicalScore)(keyword, `${r.name || ''} ${r.text || ''}`) : 1,
                }))
                    .filter((r) => !keyword || r.score >= 0.12)
                    .slice(-limit);
            }
            return JSON.stringify({
                ok: true,
                count: rows.length,
                messages: rows.map((r) => ({
                    seq: Number(r.seq || 0),
                    message_id: String(r.message_id || ''),
                    user_id: String(r.user_id || ''),
                    user_name: String(r.user_name || ''),
                    content: String(r.content || '').slice(0, 180),
                    time: formatTime(Number(r.created_at || 0)),
                    score: r.score,
                })),
            });
        },
    };
    const getUserRiskSummaryTool = {
        name: 'get_user_risk_summary',
        description: '查询指定群成员近 30 天内经过时间衰减计算的合规与误判历史摘要（只读）。在判断某人是否是惯犯或曾被误伤时调用。',
        parameters: {
            type: 'object',
            properties: {
                user_id: { type: 'string', description: '目标成员 QQ 号' },
            },
            required: ['user_id'],
        },
        timeoutMs: 2500,
        async execute(args) {
            const userId = String(args?.user_id || '').trim();
            if (!userId)
                return JSON.stringify({ ok: false, error: '缺少 user_id' });
            if (!deps.agentStore || typeof deps.agentStore.getUserRiskHistory !== 'function') {
                return JSON.stringify({ ok: true, user_id: userId, summaryText: '暂无持久化历史记录' });
            }
            const history = deps.agentStore.getUserRiskHistory(deps.groupId, userId, {
                windowDays: 30,
                now: nowFn(),
            });
            const summary = (0, risk_feedback_1.computeUserRiskSummary)(history, nowFn());
            return JSON.stringify({
                ok: true,
                user_id: userId,
                upheldCount: summary.upheldCount,
                executedCount: summary.executedCount,
                revokedCount: summary.revokedCount,
                decayedScore: summary.decayedScore,
                riskMultiplier: summary.riskMultiplier,
                level: summary.level,
                cautionFalsePositive: summary.cautionFalsePositive,
                summaryText: summary.promptText || '近 30 天无违规记录',
            });
        },
    };
    return [searchMemoryTool, searchHistoryTool, getUserRiskSummaryTool];
}
