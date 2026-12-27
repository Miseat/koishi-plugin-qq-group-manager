"use strict";
/**
 * AI 回复引擎。
 *
 * 一次「收到消息」的完整流程：
 *   record()  记录到上下文（所有消息都记，包括被管控/指令之外的人话）
 *   handle()  判定是否接话 → 组装提示词 → （可选）解析图片 → 调模型
 *             → 输出正文 / <pass/> → 发送 → 把自己的回复写回上下文
 *
 * 关键取舍：
 * - 决策与生成合并为一次模型调用，避免"兴趣判定答非所问、生成又挑另一条"；
 * - 只回应当前消息，引用与回答永远一致；
 * - 允许模型用 <pass/> 主动放弃，放弃也重置计数，避免每条消息都空转调用。
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AiEngine = void 0;
const state_1 = require("./state");
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const learn_1 = require("./learn");
const trigger_1 = require("./trigger");
const prompt_1 = require("./prompt");
const provider_1 = require("./provider");
const vision_1 = require("./vision");
const memory_1 = require("./memory");
const pools_1 = require("./pools");
const topic_cache_1 = require("./topic-cache");
const burst_1 = require("./burst");
const names_1 = require("../core/names");
const text_1 = require("../core/text");
const group_rule_1 = require("../core/group-rule");
const hooks_1 = require("./hooks");
const reply_target_1 = require("./reply-target");
const websearch_1 = require("./websearch");
const loop_1 = require("./tools/loop");
const action_guard_1 = require("./agent/action-guard");
const intent_router_1 = require("./agent/intent-router");
const budget_guard_1 = require("./agent/budget-guard");
const reflection_1 = require("./agent/reflection");
const agent_memory_1 = require("./tools/agent-memory");
const web_search_1 = require("./tools/web-search");
const read_webpage_1 = require("./tools/read-webpage");
const qq_actions_1 = require("./tools/qq-actions");
/** AI 回复的拟人总时长（黑盒，不暴露配置）：从收到消息到发出，落在 2–6 秒。 */
const AI_HUMAN_DELAY_MIN_MS = 2_000;
const AI_HUMAN_DELAY_MAX_MS = 6_000;
const PASS_RE = /^\s*<(?:pass\s*\/?|不回复)>/i;
function cleanReply(text, selfName) {
    let out = String(text || '')
        .replace(/^\s*```[a-zA-Z0-9_-]*\s*\n?/, '')
        .replace(/\n?\s*```\s*$/, '')
        // 防止模型输出被平台解析成图片/CQ 码（h.text 本身不解析，这里只是保持干净）
        .replace(/\[CQ:[^\]]+\]/gi, '')
        .replace(/<img\b[^>]*>/gi, '')
        // 模型偶尔会漏掉闭合或写错格式，残留的回复标签不能进入正文
        .replace(/<\/?reply\b[^>]*>/gi, '')
        .trim();
    // 去掉模型自作主张的「自称：」前缀
    const prefix = new RegExp(`^\\s*${selfName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:：]\\s*`, 'i');
    out = out.replace(prefix, '');
    // 整句被引号包住时脱掉
    if (/^[“"「].*[”"」]$/.test(out))
        out = out.slice(1, -1).trim();
    return out.replace(/\s+/g, ' ').trim();
}
/** 把服务端 usage 压成一行日志，便于观察真实 token 消耗与缓存命中 */
function usageText(usage) {
    if (!usage)
        return '';
    const input = usage.prompt_tokens ?? usage.input_tokens;
    const output = usage.completion_tokens ?? usage.output_tokens;
    const cacheHit = usage.prompt_cache_hit_tokens
        ?? usage.cached_tokens
        ?? usage.cache_read_input_tokens;
    const reasoning = usage.completion_tokens_details?.reasoning_tokens
        ?? usage.reasoning_tokens;
    const parts = [];
    if (input != null)
        parts.push(`in=${input}`);
    if (output != null)
        parts.push(`out=${output}`);
    if (cacheHit != null)
        parts.push(`cache=${cacheHit}`);
    if (reasoning != null)
        parts.push(`reasoning=${reasoning}`);
    return parts.join(',');
}
function clipReply(text, maxChars) {
    const max = Math.max(20, maxChars || 120);
    if (text.length <= max)
        return text;
    const slice = text.slice(0, max).replace(/<at\b[^>]*$/i, '');
    const boundary = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'), slice.lastIndexOf('，'), slice.lastIndexOf(';'), slice.lastIndexOf('；'));
    if (boundary >= max * 0.5)
        return slice.slice(0, boundary + 1);
    return `${slice}…`;
}
function seasonOfMonth(month) {
    if (month >= 3 && month <= 5)
        return '春';
    if (month >= 6 && month <= 8)
        return '夏';
    if (month >= 9 && month <= 11)
        return '秋';
    return '冬';
}
/** 主动话题用：把当前时间渲染成“2026年1月15日星期四 10:00（冬）” */
function formatNowText(date) {
    const formatted = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        weekday: 'long',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).format(date);
    const month = Number(new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        month: 'numeric',
    }).format(date));
    return `${formatted}（${seasonOfMonth(month)}）`;
}
function newTraceId() {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
function classifyModelFailure(result) {
    const status = Number(result?.status || 0);
    if (status === 401 || status === 403)
        return 'auth';
    if (status === 429)
        return 'rate_limit';
    if (status >= 500)
        return 'http_5xx';
    if (status >= 400)
        return 'http_4xx';
    const error = String(result?.error || '');
    if (/timeout|timed out|abort/i.test(error))
        return 'timeout';
    if (/empty|空内容|no content/i.test(error))
        return 'empty';
    return 'error';
}
class AiEngine {
    state;
    /** 外部插件扩展点：提示词风格段 + 输出过滤 */
    hooks;
    provider;
    memoryProvider = null;
    names;
    rng;
    now;
    fetchImpl;
    host;
    config;
    searchCache = new Map();
    searchRate = new Map();
    searchUnsupportedUntil = 0;
    /** 自动归纳：按作用域累计被挤出的消息 */
    learnStore = new learn_1.LearnStore();
    /** 自动归纳：每个作用域每天的次数，防刷额度 */
    learnDaily = new Map();
    /** 自动归纳：空闲兜底定时器 */
    learnTimer = null;
    /** 状态持久化：退出/定时把上下文与待归纳桶写到 data/qqgm-ai-state.json */
    persistEnabled = true;
    persistTimer = null;
    /** 按群日预算硬上限守护 */
    budgetGuard = new budget_guard_1.GroupBudgetGuard();
    /** 对话反思限流器（每群每小时最多 6 次） */
    dialogueReflectionLimiter = new reflection_1.ReflectionRateLimiter(6);
    /** 短期新话题缓存池（与长期记忆严格单向隔离） */
    topicCache = new topic_cache_1.EphemeralTopicCache();
    /** 主动发言前置多句攒批与平滑衰减内置 CD 协调器 */
    burstCoordinator;
    /** 按群内存缓存最近加载的长期记忆锚点（仅用于 record() 同步判定是否命中旧池，不反写新话题槽） */
    memoryAnchorsCache = new Map();
    constructor(host, deps = {}) {
        this.host = host;
        this.config = host.config;
        this.state = deps.state ?? new state_1.AiState();
        // 默认独立注册表；主插件通过 deps.hooks 注入进程级单例，
        // 这样主插件重载后外部插件注册的钩子不会丢。
        this.hooks = deps.hooks ?? new hooks_1.AiHookRegistry(host.logger);
        this.provider = deps.provider ?? new provider_1.ChatProvider(host.config, host.logger);
        this.memoryProvider = deps.memoryProvider ?? null;
        this.names = new names_1.NameResolver({
            getOneBotApi: (session) => host.getOneBotApi(session),
            toGroupId: (session) => host.toGroupId(session),
            logger: host.logger,
        });
        this.rng = deps.rng ?? Math.random;
        this.now = deps.now ?? Date.now;
        this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
        this.burstCoordinator = new burst_1.BurstCoordinator({ now: this.now });
        // 只有配置明确为 true 才持久化。生产环境 Schema 默认就是 true；
        // 测试里用裸对象构造引擎时不会误写/误读仓库目录下的状态文件。
        this.persistEnabled = host.config?.persistAiState === true;
        this.restorePersistedState();
        // 空闲兜底：消息量迟迟不满阈值时，超时后归纳一次
        this.startLearnTimer();
    }
    // ---------------------------------------------------------------- 持久化
    /** 持久化文件路径（Koishi 数据目录下） */
    stateFilePath() {
        const base = this.host?.ctx?.baseDir || process.cwd();
        return path.join(base, 'data', 'qqgm-ai-state.json');
    }
    /** 精简一条记录用于落盘：去掉图片（Data URL 太大），文本做上限 */
    slimRecord(record) {
        return {
            id: String(record.id || ''),
            userId: String(record.userId || ''),
            name: String(record.name || ''),
            role: record.role || 'unknown',
            text: String(record.text || '').slice(0, 600),
            quote: record.quote
                ? {
                    name: String(record.quote.name || ''),
                    userId: String(record.quote.userId || ''),
                    text: String(record.quote.text || '').slice(0, 200),
                    id: String(record.quote.id || ''),
                }
                : undefined,
            forwardText: record.forwardText ? String(record.forwardText).slice(0, 1200) : undefined,
            mentions: Array.isArray(record.mentions) ? record.mentions.map(String).slice(0, 20) : [],
            atBot: !!record.atBot,
            self: !!record.self,
            at: Number(record.at) || 0,
            seq: Number(record.seq) > 0 ? Number(record.seq) : undefined,
            topicId: record.topicId ? String(record.topicId) : undefined,
            command: record.command ? true : undefined,
        };
    }
    reviveRecord(raw) {
        if (!raw || typeof raw !== 'object')
            return null;
        const text = String(raw.text || '').trim();
        if (!text && !raw.command)
            return null;
        return {
            id: String(raw.id || `restored-${Math.random().toString(36).slice(2, 8)}`),
            userId: String(raw.userId || ''),
            name: String(raw.name || raw.userId || ''),
            role: raw.role || 'unknown',
            text,
            images: [],
            quote: raw.quote?.text
                ? {
                    name: String(raw.quote.name || ''),
                    userId: String(raw.quote.userId || ''),
                    text: String(raw.quote.text || ''),
                    id: String(raw.quote.id || ''),
                    images: [],
                }
                : undefined,
            forwardText: raw.forwardText ? String(raw.forwardText) : undefined,
            mentions: Array.isArray(raw.mentions) ? raw.mentions.map(String) : [],
            atBot: !!raw.atBot,
            self: !!raw.self,
            at: Number(raw.at) || 0,
            seq: Number(raw.seq) > 0 ? Number(raw.seq) : undefined,
            topicId: raw.topicId ? String(raw.topicId) : undefined,
            command: !!raw.command,
        };
    }
    /**
     * 恢复上次退出时的状态。
     *
     * - 最近上下文：只恢复 6 小时以内的，避免重启后把很久以前的消息当成“最近”；
     * - 未归纳消息桶：全部恢复（它们还没变成记忆，丢了就真丢了）；
     * - 计数、模型调用冷却、伪随机加成、点名跟随：一并恢复。
     */
    restorePersistedState() {
        if (!this.persistEnabled)
            return;
        const file = this.stateFilePath();
        let data;
        try {
            data = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
        catch {
            return;
        }
        if (!data || data.version !== 1)
            return;
        const now = this.now();
        const ttl = 6 * 60 * 60 * 1000;
        let groups = 0;
        let learns = 0;
        for (const [key, raw] of Object.entries(data.groups || {})) {
            const item = raw;
            if (!item || typeof item !== 'object')
                continue;
            const st = new state_1.GroupState();
            st.counter = Math.max(0, Number(item.counter) || 0);
            st.lastAttemptAt = Math.max(0, Number(item.lastAttemptAt) || 0);
            st.lastCooldownNoticeAt = Math.max(0, Number(item.lastCooldownNoticeAt) || 0);
            st.randomBoost = Math.min(1, Math.max(0, Number(item.randomBoost) || 0));
            const followup = item.followup;
            if (followup && Number(followup.expiresAt) > now && typeof followup.userId === 'string') {
                st.followup = followup;
            }
            if (Array.isArray(item.thread)) {
                for (const entry of item.thread) {
                    if (entry && Number(entry.expiresAt) > now && typeof entry.summary === 'string') {
                        st.pushThreadEntry(entry);
                    }
                }
            }
            st.records = (Array.isArray(item.records) ? item.records : [])
                .map((record) => this.reviveRecord(record))
                .filter((record) => !!record)
                .filter((record) => now - record.at <= ttl);
            if (st.records.length > this.contextWindow) {
                st.records = st.records.slice(-this.contextWindow);
            }
            const maxSeq = st.records.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0);
            if (maxSeq > 0)
                st.nextLocalSeq = maxSeq + 1;
            if (!st.records.length) {
                st.counter = 0;
                st.followup = null;
                // 上下文过期就不恢复这个会话，避免凭空出现一个空状态
                continue;
            }
            this.state.set(key, st);
            groups += 1;
        }
        for (const [key, raw] of Object.entries(data.learn || {})) {
            const item = raw;
            const idx = key.indexOf(':');
            if (idx < 0 || !item || typeof item !== 'object')
                continue;
            const bucket = new learn_1.LearnBucket();
            bucket.records = (Array.isArray(item.records) ? item.records : [])
                .map((record) => this.reviveRecord(record))
                .filter((record) => !!record);
            bucket.lastActivityAt = Number(item.lastActivityAt) || 0;
            bucket.lastLearnedAt = Number(item.lastLearnedAt) || 0;
            if (!bucket.records.length)
                continue;
            this.learnStore.set(key.slice(0, idx), key.slice(idx + 1), bucket);
            learns += 1;
        }
        for (const pair of Array.isArray(data.learnDaily) ? data.learnDaily : []) {
            if (Array.isArray(pair) && pair.length === 2) {
                this.learnDaily.set(String(pair[0]), Math.max(0, Number(pair[1]) || 0));
            }
        }
        if (groups || learns) {
            this.host.logger?.info?.(`[ai-state] 已恢复 ${groups} 个会话、${learns} 个待归纳桶`);
        }
    }
    /** 落盘当前状态（同步、原子替换，dispose 时调用） */
    flushPersistedState() {
        if (!this.persistEnabled)
            return;
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
        }
        try {
            const file = this.stateFilePath();
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = `${file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(this.snapshotState()), 'utf8');
            fs.renameSync(tmp, file);
        }
        catch (error) {
            this.host.logger?.warn?.(`[ai-state] 保存失败: ${String(error)}`);
        }
    }
    snapshotState() {
        const groups = {};
        for (const [key, st] of this.state.entries()) {
            if (!st.records.length && !st.counter && !st.randomBoost)
                continue;
            groups[key] = {
                counter: st.counter,
                lastAttemptAt: st.lastAttemptAt,
                lastCooldownNoticeAt: st.lastCooldownNoticeAt,
                randomBoost: st.randomBoost,
                followup: st.followup,
                thread: st.thread.filter((it) => Number(it.expiresAt) > this.now()),
                records: st.records.map((record) => this.slimRecord(record)),
            };
        }
        const learn = {};
        for (const item of this.learnStore.entries()) {
            learn[`${item.kind}:${item.scopeId}`] = {
                lastActivityAt: item.bucket.lastActivityAt,
                lastLearnedAt: item.bucket.lastLearnedAt,
                records: item.bucket.records.map((record) => this.slimRecord(record)),
            };
        }
        return {
            version: 1,
            savedAt: this.now(),
            groups,
            learn,
            learnDaily: [...this.learnDaily.entries()],
        };
    }
    /** 防抖落盘：状态变化频繁，最多 3 秒写一次 */
    schedulePersist() {
        if (!this.persistEnabled || this.persistTimer)
            return;
        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            this.flushPersistedState();
        }, 3000);
        if (this.persistTimer.unref)
            this.persistTimer.unref();
    }
    // ---------------------------------------------------------------- 配置
    groupKey(session) {
        if (!session?.guildId)
            return '';
        return `${session.platform ?? 'unknown'}:${session.guildId}`;
    }
    ruleFor(session) {
        return (0, group_rule_1.findGroupRule)(this.config.groupRules, String(session?.guildId ?? ''));
    }
    /**
     * 读配置：该群 groupRules 里有同名非空值就用它，否则回落到全局。
     * 这样频率限制（阈值/概率/模型调用冷却）可以按群单独设置。
     */
    setting(session, key) {
        const rule = this.ruleFor(session);
        const value = rule ? rule[key] : undefined;
        if (value === undefined || value === null || value === '')
            return this.config[key];
        return value;
    }
    resolveEnabled(session) {
        const rule = this.ruleFor(session);
        if (rule && typeof rule.enableAiReply === 'boolean')
            return rule.enableAiReply;
        return !!this.config.enableAiReply;
    }
    get contextWindow() {
        const value = Number(this.config.aiContextWindow ?? 24);
        return Math.max(6, Math.min(100, Number.isFinite(value) ? value : 24));
    }
    get selfName() {
        const persona = this.activePersona();
        return String(persona?.selfName || this.config.aiAgentName || 'bot').trim() || 'bot';
    }
    activePersona() {
        const id = String(this.config.aiActivePersona ?? '').trim();
        if (!id)
            return null;
        const list = Array.isArray(this.config.aiPersonas) ? this.config.aiPersonas : [];
        return list.find((item) => String(item?.id ?? '').trim() === id) ?? null;
    }
    get personaPrompt() {
        const persona = this.activePersona();
        return String(persona?.prompt || this.config.aiSystemPrompt || '').trim();
    }
    get maxReplyChars() {
        const value = Number(this.config.aiMaxReplyChars ?? 120);
        return Math.max(20, Math.min(500, Number.isFinite(value) ? value : 120));
    }
    /** 上下文分区随记忆库一起启用；记忆关掉时不额外读文件、不加标签。 */
    get poolContextEnabled() {
        return !!this.config.enableMemory && this.config.memoryInAi !== false;
    }
    get debugPrompt() {
        return !!this.config.aiDebugPrompt;
    }
    /**
     * 历史上下文按字数裁剪（aiContextMaxChars，0=不限）。
     * 从最新往前累加，至少保留最近 4 条，避免一刀切掉当前对话。
     */
    clampContext(records) {
        const limit = Math.max(0, Number(this.config.aiContextMaxChars ?? 0));
        if (!limit || !records.length)
            return records;
        const out = [];
        let total = 0;
        for (let i = records.length - 1; i >= 0; i -= 1) {
            const item = records[i];
            const size = String(item.text || '').length
                + String(item.forwardText || '').length
                + 32; // 昵称 / 时间 / 角色等渲染开销
            if (out.length >= 4 && total + size > limit)
                break;
            total += size;
            out.unshift(item);
        }
        return out;
    }
    /** 限制外部插件注入的风格段长度（aiStyleMaxChars，0=不限） */
    clampStyle(sections) {
        const limit = Math.max(0, Number(this.config.aiStyleMaxChars ?? 0));
        if (!limit || !sections.length)
            return sections;
        return sections.map((text) => {
            const value = String(text || '');
            if (value.length <= limit)
                return value;
            return `${value.slice(0, limit)}\n（以上风格说明过长已截断，保持已经给出的语气即可）`;
        });
    }
    // ---------------------------------------------------------------- 记录
    /** 是否像指令（这类消息不进上下文，避免污染） */
    isCommandLike(text) {
        const value = String(text || '').trim();
        if (!value)
            return false;
        if (/^[/.!！#＃]/.test(value))
            return true;
        if (/^\[[^\]\s]+\]/.test(value))
            return true;
        const prefixes = [this.config.command, this.config.menuCommand, 'help']
            .map((item) => String(item ?? '').trim())
            .filter(Boolean);
        return prefixes.some((prefix) => value === prefix || value.startsWith(`${prefix} `));
    }
    /** 记录一条群消息；返回落库后的记录（指令类返回 null） */
    async record(session) {
        const key = this.groupKey(session);
        if (!key || !session?.userId)
            return null;
        if (String(session.userId) === String(session.bot?.selfId ?? ''))
            return null;
        const state = this.state.get(key);
        const messageId = String(session.messageId ?? '');
        if (messageId) {
            const existing = state.records.find((item) => item.id === messageId);
            if (existing)
                return existing;
        }
        const contextWindow = this.contextWindow;
        // 先排除指令，避免为指令解析 @ / 查群名片
        const rawText = String(session.content ?? '').trim();
        if (this.isCommandLike(rawText.replace(/^\s*(<at\b[^>]*\/?>|\[CQ:at,[^\]]+\])\s*/i, ''))) {
            return null;
        }
        const identity = await this.names.identify(session);
        const rendered = await (0, text_1.renderMessage)(session, this.names.resolverFor(session), {
            selfId: String(session.bot?.selfId ?? session.selfId ?? ''),
        });
        const record = {
            id: messageId || `local-${this.now()}-${Math.random().toString(36).slice(2, 8)}`,
            userId: String(session.userId),
            name: identity.name || String(session.userId),
            role: identity.role,
            text: rendered.text,
            images: rendered.images,
            quote: rendered.quote,
            forwardText: await this.readForwards(session, rendered.forwards || []),
            mentions: rendered.mentions,
            atBot: rendered.atBot,
            self: false,
            at: Number(session.timestamp) || this.now(),
        };
        this.persistMessageAndTopic(session, record);
        // 两层话题池写入：命中长期记忆旧池的绝不进入短期新话题缓存槽
        if (this.config.aiBurstEnabled || this.setting(session, 'aiBurstEnabled')) {
            const cached = this.memoryAnchorsCache.get(key);
            const matchedOld = !!(cached && cached.blocks.length && (0, pools_1.matchMemory)(record.text, cached.blocks));
            const slotCount = Math.max(1, Math.min(8, Number(this.config.topicCacheSlotCount ?? 4)));
            const ttlMs = Math.max(5, Math.min(180, Number(this.config.topicCacheTtlMinutes ?? 25))) * 60_000;
            const ingested = this.topicCache.ingest(key, record, this.now(), {
                matchedMemory: matchedOld,
                maxSlots: slotCount,
                ttlMs,
            });
            if (ingested.slotId && !record.topicId)
                record.topicId = ingested.slotId;
        }
        const useChunked = this.config.aiContextChunked !== false;
        const evicted = useChunked
            ? state.pushChunked(record, {
                highWatermark: contextWindow,
                lowWatermark: Math.max(6, Math.round(contextWindow * 0.65)),
                maxChars: Math.max(0, Number(this.config.aiContextMaxChars ?? 12000)),
            })
            : state.push(record, contextWindow);
        this.emitEvicted(evicted, key, session);
        state.counter += 1;
        this.schedulePersist();
        return record;
    }
    /** 非阻塞落库群历史消息与更新话题生命周期状态机，并将稳定 seq 与 topicId 回绑到 record */
    persistMessageAndTopic(session, record) {
        try {
            const gid = String(session?.guildId || '').trim();
            if (!gid || !record?.text || record.command)
                return;
            const agentStore = typeof this.host?.getAgentStore === 'function'
                ? this.host.getAgentStore()
                : null;
            if (!agentStore)
                return;
            const candidate = (0, agent_memory_1.extractTopicCandidate)(record.text);
            let topicId = '';
            if (typeof agentStore.updateTopicState === 'function') {
                const topic = agentStore.updateTopicState(gid, candidate
                    ? { topicKey: candidate.topicKey, name: candidate.name, keywords: candidate.keywords, now: record.at || this.now() }
                    : { now: record.at || this.now() });
                if (topic?.topic_key)
                    topicId = String(topic.topic_key);
            }
            if (topicId)
                record.topicId = topicId;
            if (typeof agentStore.recordMessage === 'function') {
                const saved = agentStore.recordMessage({
                    groupId: gid,
                    messageId: record.id,
                    userId: record.userId,
                    userName: record.name,
                    content: record.text,
                    topicId,
                    inContext: 1,
                    createdAt: record.at || this.now(),
                });
                if (saved && Number(saved.seq) > 0)
                    record.seq = Number(saved.seq);
            }
        }
        catch {
            /* 历史落库异常不影响主消息链路 */
        }
    }
    /** 追加一条系统注记（复读等），不进计数、不触发 */
    note(text, groupKey, session) {
        const key = groupKey || (session ? this.groupKey(session) : '');
        if (!key || !text?.trim())
            return;
        const state = this.state.get(key);
        const evicted = state.push({
            id: `note-${this.now()}-${Math.random().toString(36).slice(2, 6)}`,
            userId: 'system',
            name: '系统',
            role: 'unknown',
            text: String(text).trim(),
            images: [],
            mentions: [],
            atBot: false,
            self: false,
            at: this.now(),
            command: true,
        }, this.contextWindow);
        this.emitEvicted(evicted, groupKey, session);
        this.schedulePersist();
    }
    /** 机器人自己发出的消息：写回上下文，解决"说完就忘" */
    recordSelf(session, text, id, quote) {
        const key = this.groupKey(session);
        if (!key || !text?.trim())
            return;
        const state = this.state.get(key);
        const evicted = state.push({
            id: id || `self-${this.now()}-${Math.random().toString(36).slice(2, 6)}`,
            userId: String(session.bot?.selfId ?? ''),
            name: this.selfName,
            role: 'unknown',
            text: String(text).trim(),
            images: [],
            quote,
            mentions: [],
            atBot: false,
            self: true,
            at: this.now(),
        }, this.contextWindow);
        this.emitEvicted(evicted, key, session);
        this.schedulePersist();
    }
    /** 主动话题等非 handle 路径发消息后，补一条自身发言到上下文 */
    recordSelfText(groupId, text) {
        const bot = this.findBot();
        this.recordSelf({
            guildId: String(groupId),
            platform: 'onebot',
            bot: { selfId: bot?.selfId },
        }, text);
    }
    /** 发送失败时撤回预先写入的自身发言，避免上下文出现没发出去的话 */
    removeSelfRecord(session, id) {
        const key = this.groupKey(session);
        const state = key ? this.state.peek(key) : undefined;
        if (!state)
            return;
        state.records = state.records.filter((record) => record.id !== id);
        this.schedulePersist();
    }
    /**
     * 把本次被挤出上下文的消息交给外部插件（用于自动归纳沉淀）。
     * 失败不影响主流程。
     */
    /**
     * 上下文挤出后的两件事：
     *   1. 交给外部插件（registerContextEvicted，可选）
     *   2. 内建自动归纳：累计到阈值或空闲后总结成一条记忆写回
     * 任何一步失败都不影响正常聊天。
     */
    emitEvicted(evicted, groupKey, session) {
        if (!evicted || !evicted.length)
            return;
        const isDirect = session?.isDirect === true || !session?.guildId;
        const guildId = String(session?.guildId || "");
        const userId = String(session?.userId || "");
        const kind = isDirect ? "private" : "group";
        const scopeId = isDirect ? userId : guildId;
        if (!scopeId)
            return;
        const cfg = this.config || {};
        // ---------- 1) 分发给外部插件 ----------
        if (this.hooks && typeof this.hooks.runContextEvicted === "function") {
            const payload = evicted.map((item) => ({
                id: item.id,
                userId: item.userId,
                name: item.name,
                role: item.role,
                text: item.text,
                self: item.self,
                at: item.at,
                command: item.command,
            }));
            void this.hooks
                .runContextEvicted({
                groupId: guildId,
                kind,
                scopeId,
                session,
                evicted: payload,
                window: this.contextWindow,
            })
                .catch((error) => {
                this.host.logger?.warn?.(`[ai-evicted] 分发失败: ${String(error)}`);
            });
        }
        // ---------- 2) 内建自动归纳 ----------
        if (!cfg.memoryAutoLearn)
            return;
        if (!cfg.enableMemory || cfg.memoryAutoLearn === false)
            return;
        if (!this.resolveEnabled(session))
            return;
        const allow = Array.isArray(cfg.memoryAutoLearnGroups) ? cfg.memoryAutoLearnGroups.map(String) : [];
        if (allow.length && !allow.includes(guildId) && !allow.includes(userId))
            return;
        const bucket = this.learnStore.get(kind, scopeId);
        const threshold = Math.max(1, Math.round(this.contextWindow * (Number(cfg.memoryLearnThresholdScale) || 1)));
        const fire = bucket.push(evicted, threshold, this.now());
        this.schedulePersist();
        if (fire) {
            void this.learnAndReport(kind, scopeId, bucket, "threshold", session);
        }
    }
    /** 归纳并（可选）回推到原会话 */
    /** 启动空闲兜底定时器；每 5 分钟检查一次 */
    startLearnTimer() {
        if (this.learnTimer)
            return;
        const cfg = this.config || {};
        if (!cfg.memoryAutoLearn)
            return;
        const idleHours = Math.max(1, Number(cfg.memoryLearnIdleHours) || 8);
        const idleMs = idleHours * 60 * 60 * 1000;
        this.learnTimer = setInterval(() => {
            try {
                const pending = this.learnStore.idleList(this.now(), idleMs);
                for (const item of pending) {
                    void this.learnAndReport(item.kind, item.scopeId, item.bucket, "idle");
                }
            }
            catch (error) {
                this.host.logger?.warn?.(`[memory-learn] 空闲检查失败: ${String(error)}`);
            }
        }, 5 * 60 * 1000);
        if (this.learnTimer.unref)
            this.learnTimer.unref();
    }
    /** 资源清理：落盘状态、停止定时器、清空缓存 */
    dispose() {
        this.flushPersistedState();
        if (this.learnTimer) {
            clearInterval(this.learnTimer);
            this.learnTimer = null;
        }
        this.learnStore.clear();
        this.learnDaily.clear();
        this.searchCache.clear();
        this.searchRate.clear();
        this.burstCoordinator.dispose();
        this.topicCache.clear();
        this.memoryAnchorsCache.clear();
    }
    async learnAndReport(kind, scopeId, bucket, reason, session) {
        const cfg = this.config || {};
        const records = bucket.drain();
        if (!records.length)
            return;
        this.schedulePersist();
        const scope = { kind, id: scopeId };
        let targetRecords = records;
        // 单向反哺记忆：群聊优先只读读取达到热度的新话题缓存簇（绝不反写缓存槽）
        if (kind === 'group') {
            const gKey = this.groupKey(session) || `onebot:${scopeId}`;
            const ttlMs = Math.max(5, Math.min(180, Number(cfg.topicCacheTtlMinutes ?? 25))) * 60_000;
            const clusters = this.topicCache.exportReadyClusters(gKey, this.now(), { minMessages: 3, ttlMs });
            if (clusters.length) {
                const clustered = clusters.flatMap((c) => c.records);
                if (clustered.length)
                    targetRecords = clustered;
            }
        }
        let saved = await this.summarizeRecords(targetRecords, kind, scope, reason);
        if ((!saved || !saved.text) && targetRecords !== records) {
            saved = await this.summarizeRecords(records, kind, scope, reason);
        }
        if (!saved || !saved.text)
            return;
        if (cfg.memoryLearnPushBack === false)
            return;
        const text = (saved.consolidated ? `刚整理了记忆：${saved.text}` : `刚记住了：${saved.text}`).slice(0, 300);
        try {
            if (kind === "private") {
                const bot = (kind === "private" && session?.bot) || null;
                const targetBot = bot || this.findBot();
                if (targetBot)
                    await targetBot.sendMessage(scopeId, text, { userId: scopeId });
            }
            else {
                const targetBot = session?.bot || this.findBot();
                if (targetBot)
                    await targetBot.sendMessage(scopeId, text, { guildId: scopeId, channelId: scopeId });
            }
        }
        catch (error) {
            this.host.logger?.warn?.(`[memory-learn] 回推失败 ${kind}:${scopeId}: ${String(error)}`);
        }
    }
    /** 把一批消息归纳成一条记忆并写入对应作用域；返回写入结果或 null */
    /** 解析会话对应的记忆作用域 */
    scopeForSession(session) {
        const kind = session?.guildId ? "group" : "private";
        const id = String(session?.guildId || session?.userId || "");
        if (!id)
            return null;
        const scope = typeof this.host.memoryScopeOf === "function"
            ? this.host.memoryScopeOf(session)
            : { kind, id };
        return { kind, id, scope };
    }
    /**
     * [memory] summarize：立即触发一次归纳。
     *
     * 优先用「已被挤出、还没归纳」的待归纳桶；桶空时退化为最近上下文，
     * 这样手动触发不会因为还没挤出消息而什么都不做。
     */
    async learnNow(session) {
        const ctx = this.scopeForSession(session);
        if (!ctx)
            return { ok: false, entries: 0, text: "", reason: "no-scope" };
        const bucket = this.learnStore.get(ctx.kind, ctx.id);
        // 先快照、成功后只移除这一次消费的消息：模型失败时不丢待归纳数据
        let records = bucket.records.slice();
        let source = "bucket";
        if (!records.length) {
            const platform = String(session?.platform || "onebot");
            let state = this.state.peek(`${platform}:${ctx.id}`);
            if (!state) {
                for (const [key, value] of this.state.entries()) {
                    if (key.endsWith(`:${ctx.id}`)) {
                        state = value;
                        break;
                    }
                }
            }
            const limit = Math.max(10, Math.min(40, Number(this.config.aiContextWindow) || 30));
            records = state
                ? state.records
                    .filter((record) => !record.command && String(record.text || "").trim())
                    .slice(-limit)
                : [];
            source = "context";
        }
        if (!records.length)
            return { ok: false, entries: 0, text: "", reason: "empty" };
        const saved = await this.summarizeRecords(records, ctx.kind, ctx.scope, `manual-${source}`);
        if (!saved)
            return { ok: false, entries: 0, text: "", reason: "none" };
        if (source === "bucket") {
            const consumed = new Set(records);
            bucket.records = bucket.records.filter((record) => !consumed.has(record));
        }
        return { ok: true, entries: saved.entries || 0, text: saved.text, reason: source };
    }
    /**
     * [memory] organize：立即整理一次。
     *
     * 把每个分类里 ≥2 条的自动记忆合并成 1 条；手动记忆不动。
     */
    async organizeNow(session) {
        const ctx = this.scopeForSession(session);
        if (!ctx)
            return { ok: false, before: 0, categories: 0, removed: 0, after: 0, reason: "no-scope" };
        let autoBlocks = [];
        try {
            const content = await this.host.readMemoryFile(ctx.scope);
            autoBlocks = (0, memory_1.splitMemoryBlocks)(content)
                .map((item) => item.text)
                .filter((item) => (0, learn_1.isAutoMemoryBlock)(item));
        }
        catch {
            autoBlocks = [];
        }
        if (!autoBlocks.length) {
            return { ok: false, before: 0, categories: 0, removed: 0, after: 0, reason: "empty" };
        }
        const before = autoBlocks.length;
        const byCategory = new Map();
        for (const block of autoBlocks) {
            const category = (0, learn_1.memoryBlockCategory)(block);
            const list = byCategory.get(category) || [];
            list.push(block);
            byCategory.set(category, list);
        }
        const maxChars = Math.max(40, Number(this.config.memoryLearnConsolidateMaxChars) || 90);
        let categories = 0;
        let estimatedRemoved = 0;
        for (const [category, list] of byCategory) {
            if (list.length < 2)
                continue;
            try {
                const merged = await this.consolidateMemories(ctx.kind, list, "", maxChars, category, String(ctx.scope.id || ""));
                if (!merged)
                    continue;
                await this.host.commitAutoMemory(ctx.scope, {
                    add: merged,
                    remove: list,
                    label: learn_1.AUTO_MEMORY_LABEL,
                    category,
                });
                categories += 1;
                estimatedRemoved += list.length - 1;
            }
            catch (error) {
                this.host.logger?.warn?.(`[memory-organize] 压缩失败（${category}）: ${String(error)}`);
            }
        }
        let after = Math.max(0, before - estimatedRemoved);
        let rereadOk = false;
        try {
            const content = await this.host.readMemoryFile(ctx.scope);
            after = (0, memory_1.splitMemoryBlocks)(content)
                .map((item) => item.text)
                .filter((item) => (0, learn_1.isAutoMemoryBlock)(item)).length;
            rereadOk = true;
        }
        catch { /* ignore */ }
        const removed = rereadOk ? Math.max(0, before - after) : estimatedRemoved;
        if (categories > 0 && rereadOk && after >= before) {
            this.host.logger?.warn?.(`[memory-organize] 合并后自动记忆条数未减少（before=${before}, after=${after}），请检查记忆后端删除逻辑`);
        }
        return { ok: true, before, categories, removed, after, reason: "manual" };
    }
    async summarizeRecords(records, kind, scope, reason) {
        const cfg = this.config || {};
        // 每日上限
        const day = new Date();
        const dayStamp = `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
        const dailyKey = `${kind}:${scope.id}:${dayStamp}`;
        const limit = Math.max(1, Number(cfg.memoryLearnDailyLimit) || 30);
        const used = this.learnDaily.get(dailyKey) || 0;
        if (used >= limit) {
            this.host.logger?.info?.(`[memory-learn] 已达每日上限 ${limit}（${kind}:${scope.id}）`);
            return null;
        }
        const prompt = (0, learn_1.buildSummaryPrompt)(records, { kind, selfName: this.selfName });
        let raw = "";
        try {
            const result = await this.callModel({
                system: prompt.system,
                user: prompt.user,
                temperature: 0.3,
                maxTokens: 400,
                model: String(cfg.memoryLearnModel || "").trim() || undefined,
                disableThinking: cfg.aiBackgroundDisableThinking !== false,
            }, { kind: 'memory', groupId: String(scope.id), trigger: 'summarize' });
            if (!result || !result.ok) {
                this.host.logger?.warn?.(`[memory-learn] 归纳调用失败: ${result && result.error}`);
                return null;
            }
            raw = String(result.text || "");
            if (usageText(result.usage)) {
                this.host.logger?.info?.(`[memory-learn] 归纳 token ${usageText(result.usage)}（${kind}:${scope.id}）`);
            }
        }
        catch (error) {
            this.host.logger?.warn?.(`[memory-learn] 归纳异常: ${String(error)}`);
            return null;
        }
        const maxChars = Math.max(40, Number(cfg.memoryLearnMaxChars) || 150);
        const entries = (0, learn_1.parseSummaryEntries)(raw, maxChars);
        if (!entries.length)
            return null;
        // 去重：分别和已有正文比较
        let existing = [];
        try {
            const content = await this.host.readMemoryFile(scope);
            existing = (0, memory_1.splitMemoryBlocks)(String(content || ""))
                .map((item) => (0, learn_1.memoryBlockBody)(item.text))
                .filter(Boolean);
        }
        catch {
            existing = [];
        }
        const threshold = Number(cfg.memoryLearnDuplicateThreshold) || 0.55;
        const accepted = entries.filter((entry) => !(0, learn_1.isDuplicate)(entry.text, existing, threshold));
        if (!accepted.length) {
            this.host.logger?.info?.(`[memory-learn] 跳过重复记忆（${kind}:${scope.id}）`);
            return null;
        }
        const seqs = records
            .map((r) => Number(r?.seq || 0))
            .filter((n) => n > 0);
        const sourceSeqs = seqs.length
            ? (Math.min(...seqs) === Math.max(...seqs) ? `${seqs[0]}` : `${Math.min(...seqs)}-${Math.max(...seqs)}`)
            : '';
        const savedList = [];
        for (const entry of accepted) {
            try {
                savedList.push(await this.saveLearnedMemory(kind, scope, entry.text, entry.category, sourceSeqs));
            }
            catch (error) {
                this.host.logger?.warn?.(`[memory-learn] 写入失败（${entry.category}）: ${String(error)}`);
            }
        }
        if (!savedList.length)
            return null;
        this.learnDaily.set(dailyKey, used + 1);
        const consolidated = savedList.some((item) => item.consolidated);
        const removed = savedList.reduce((sum, item) => sum + item.removed, 0);
        const categories = savedList.map((item) => item.category).join("、");
        this.host.logger?.info?.(`[memory-learn] 已记入 ${kind}:${scope.id}（${reason}） ${savedList.length} 条，分类：${categories}`
            + (consolidated ? `，压缩 ${removed} 条旧记忆` : ""));
        return {
            text: savedList.map((item) => `${item.category}：${item.text}`).join("；"),
            consolidated,
            removed,
            entries: savedList.length,
        };
    }
    /**
     * 自动归纳写入策略（分类版）：
     *   - 记忆按分类存，一条只属于一类；
     *   - 同一分类累计 N 条（默认 5）时，把最早的 N-1 条 + 本次压成 1 条；
     *   - 自动记忆总数超过上限（默认 15）时，压缩条数最多的分类里最老的一组；
     *   - 压缩失败时退回普通追加，不丢数据，下次归纳会再试。
     */
    async saveLearnedMemory(kind, scope, text, category = "其他", sourceSeqs = "") {
        const cfg = this.config || {};
        const host = this.host;
        const cat = (0, learn_1.normalizeMemoryCategory)(category);
        const canConsolidate = cfg.memoryLearnConsolidate !== false
            && typeof host.commitAutoMemory === "function";
        if (!canConsolidate) {
            await host.saveMemoryToFile("", text, scope, `${learn_1.AUTO_MEMORY_LABEL} · ${cat}`);
            return { text, consolidated: false, removed: 0, category: cat };
        }
        const every = Math.max(2, Number(cfg.memoryLearnConsolidateEvery) || 5);
        const maxEntries = Math.max(1, Number(cfg.memoryLearnMaxEntries) || 15);
        const maxChars = Math.max(40, Number(cfg.memoryLearnConsolidateMaxChars) || 90);
        let autoBlocks = [];
        try {
            const content = await host.readMemoryFile(scope);
            autoBlocks = (0, memory_1.splitMemoryBlocks)(content)
                .map((item) => item.text)
                .filter((item) => (0, learn_1.isAutoMemoryBlock)(item));
        }
        catch {
            autoBlocks = [];
        }
        const sameCategory = autoBlocks.filter((block) => (0, learn_1.memoryBlockCategory)(block) === cat);
        const projectedSame = sameCategory.length + 1;
        const reachedBatch = projectedSame >= every;
        const reachedCap = autoBlocks.length + 1 > maxEntries && autoBlocks.length > 0;
        // 常规批量：同分类最早的 N-1 条 + 本次，正好 N 条压成 1 条
        if (reachedBatch) {
            const take = Math.max(1, Math.min(every - 1, sameCategory.length));
            const remove = sameCategory.slice(0, take);
            let stored = text;
            let consolidated = false;
            try {
                const merged = await this.consolidateMemories(kind, remove, text, maxChars, cat, String(scope?.id || ""));
                if (merged) {
                    stored = merged;
                    consolidated = true;
                }
            }
            catch (error) {
                this.host.logger?.warn?.(`[memory-learn] 压缩异常: ${String(error)}`);
            }
            await host.commitAutoMemory(scope, {
                add: stored,
                remove: consolidated ? remove : [],
                label: learn_1.AUTO_MEMORY_LABEL,
                category: cat,
            });
            return { text: stored, consolidated, removed: consolidated ? remove.length : 0, category: cat };
        }
        // 超过总上限：先压缩“条数最多”的分类里最老的一组（不带本次新记忆），再追加本次
        if (reachedCap) {
            const byCategory = new Map();
            for (const block of autoBlocks) {
                const key = (0, learn_1.memoryBlockCategory)(block);
                const list = byCategory.get(key) || [];
                list.push(block);
                byCategory.set(key, list);
            }
            let targetCategory = "";
            let targetBlocks = [];
            for (const [key, list] of byCategory) {
                if (list.length >= 2 && list.length > targetBlocks.length) {
                    targetCategory = key;
                    targetBlocks = list;
                }
            }
            if (targetBlocks.length) {
                const take = Math.max(1, Math.min(every - 1, targetBlocks.length));
                const remove = targetBlocks.slice(0, take);
                if (targetCategory === cat) {
                    // 同一分类：把本次新记忆一起并进去
                    let merged = "";
                    try {
                        merged = await this.consolidateMemories(kind, remove, text, maxChars, cat, String(scope?.id || ""));
                    }
                    catch (error) {
                        this.host.logger?.warn?.(`[memory-learn] 上限压缩异常: ${String(error)}`);
                    }
                    if (merged) {
                        await host.commitAutoMemory(scope, {
                            add: merged,
                            remove,
                            label: learn_1.AUTO_MEMORY_LABEL,
                            category: cat,
                        });
                        return { text: merged, consolidated: true, removed: remove.length, category: cat };
                    }
                }
                else {
                    // 不同分类：只压缩旧的一组，本次仍然单独追加
                    try {
                        const merged = await this.consolidateMemories(kind, remove, "", maxChars, targetCategory, String(scope?.id || ""));
                        if (merged) {
                            await host.commitAutoMemory(scope, {
                                add: merged,
                                remove,
                                label: learn_1.AUTO_MEMORY_LABEL,
                                category: targetCategory,
                            });
                        }
                    }
                    catch (error) {
                        this.host.logger?.warn?.(`[memory-learn] 上限压缩异常: ${String(error)}`);
                    }
                }
            }
        }
        await host.commitAutoMemory(scope, { add: text, label: learn_1.AUTO_MEMORY_LABEL, category: cat, topicId: cat, sourceSeqs });
        return { text, consolidated: false, removed: 0, category: cat };
    }
    /** 调模型把若干条同分类自动记忆压成一条更短的 */
    async consolidateMemories(kind, blocks, fresh, maxChars, category = "其他", scopeId = "") {
        const cfg = this.config || {};
        const marker = `## · ${learn_1.AUTO_MEMORY_LABEL}`;
        const input = fresh ? [...blocks, `${marker}\n${fresh}`] : blocks;
        const prompt = (0, learn_1.buildConsolidatePrompt)(input, { maxChars, kind, category });
        const result = await this.callModel({
            system: prompt.system,
            user: prompt.user,
            temperature: 0.2,
            maxTokens: Math.max(200, Math.min(500, maxChars * 5)),
            model: String(cfg.memoryLearnModel || "").trim() || undefined,
            disableThinking: cfg.aiBackgroundDisableThinking !== false,
        }, { kind: 'memory', groupId: scopeId, trigger: 'consolidate' });
        if (!result || !result.ok) {
            this.host.logger?.warn?.(`[memory-learn] 压缩调用失败: ${result?.error || "unknown"}`);
            return "";
        }
        return (0, learn_1.cleanSummary)(String(result.text || ""), maxChars);
    }
    findBot() {
        const bots = this.host?.ctx?.bots || this.host?.bots || [];
        return (bots || []).find((item) => item.platform === "onebot") || null;
    }
    // ---------------------------------------------------------------- 点名 / 跟随
    isMention(session, record) {
        // 渲染阶段已经确认 @ 了 bot，不依赖 session.content 的序列化格式
        if (record.atBot)
            return true;
        const selfId = String(session?.bot?.selfId ?? session?.selfId ?? '');
        if (selfId) {
            const content = String(session?.content ?? '');
            if (content.includes(`<at id="${selfId}"`))
                return true;
            const escaped = selfId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (new RegExp(`\\[CQ:at,[^\\]]*(?:qq|id)=${escaped}(?:,|\\])`, 'i').test(content))
                return true;
        }
        // 只叫名字（不带 @）是否算点名，交给 aiEnableDirectMentionTrigger 控制
        if (this.config.aiEnableDirectMentionTrigger === false)
            return false;
        const name = this.selfName.toLowerCase();
        if (!name)
            return false;
        return String(record.text || '').toLowerCase().includes(name);
    }
    addressesOthers(record, session) {
        const selfId = String(session?.bot?.selfId ?? '');
        return record.mentions.length > 0 && !record.mentions.includes(selfId);
    }
    startFollowup(state, record) {
        if (this.config.aiEnableFollowupAfterMention === false)
            return;
        const seconds = Math.max(1, Number(this.config.aiFollowupWindowSeconds ?? 120));
        state.followup = {
            userId: record.userId,
            expiresAt: this.now() + seconds * 1000,
            turns: 0,
            lastText: record.text,
        };
    }
    bumpFollowup(state, record) {
        const followup = state.followup;
        if (!followup)
            return;
        followup.turns += 1;
        followup.lastText = record.text;
        const seconds = Math.max(1, Number(this.config.aiFollowupWindowSeconds ?? 120));
        followup.expiresAt = this.now() + seconds * 1000;
        const maxTurns = Math.max(1, Number(this.config.aiFollowupMaxTurns ?? 3));
        if (followup.turns >= maxTurns)
            state.followup = null;
    }
    /**
     * 点名跟随只做「明显不是同一次对话」的硬过滤：换人、@ 别人、命令、纯表情、明确换话题。
     * 是否真的在继续刚才的话题交给模型判断（followup 时允许 <pass/>），
     * 不再用词交集比例猜语义。
     */
    getFollowup(state, record, session) {
        const followup = state.followup;
        if (!followup)
            return null;
        if (this.now() > followup.expiresAt) {
            state.followup = null;
            return null;
        }
        if (followup.userId !== record.userId)
            return null;
        if (this.addressesOthers(record, session)) {
            state.followup = null;
            return null;
        }
        const text = String(record.text || '').trim();
        if (!text || text.length <= 2)
            return null;
        if (this.isCommandLike(text) || /^[/.!！#＃]/.test(text))
            return null;
        if (/^[\u{1F300}-\u{1FAFF}\s~～!！.。]+$/u.test(text))
            return null;
        if (/(换个话题|换个问题|另外|题外话|不聊这个|先不说这个|说点别的|再问个新的)/.test(text)) {
            state.followup = null;
            return null;
        }
        return followup;
    }
    /** 被动回复（@ / 点名跟随）不清零主动接话计数，否则群里越 @ 越不主动。 */
    resetActiveCounter(state, mention, followup) {
        if (!mention && !followup)
            state.counter = 0;
    }
    // ---------------------------------------------------------------- 记忆
    async loadMemoryContext(record, state, session) {
        if (!this.config.enableMemory || this.config.memoryInAi === false)
            return { memories: [], blocks: [] };
        let content = '';
        try {
            // 按作用域读对应文件：群聊读该群，私聊读该用户
            const scope = typeof this.host.memoryScopeOf === 'function'
                ? this.host.memoryScopeOf(session)
                : null;
            content = await this.host.readMemoryFile(scope);
        }
        catch {
            return { memories: [], blocks: [] };
        }
        const rawBlocks = (0, memory_1.splitMemoryBlocks)(content);
        const blocks = rawBlocks.map((item) => {
            const body = (0, learn_1.memoryBlockBody)(item.text);
            return {
                text: body,
                category: (0, learn_1.memoryBlockCategory)(item.text),
                index: item.index,
            };
        }).filter((item) => item.text);
        if (!blocks.length) {
            const gKey = this.groupKey(session);
            if (gKey)
                this.memoryAnchorsCache.set(gKey, { at: this.now(), blocks: [] });
            return { memories: [], blocks: [] };
        }
        const gKey = this.groupKey(session);
        if (gKey)
            this.memoryAnchorsCache.set(gKey, { at: this.now(), blocks });
        if (this.config.aiAgenticMemoryEnabled !== false) {
            const thin = (0, agent_memory_1.selectThinBaselineMemories)(rawBlocks, { maxItems: 3, maxTotalChars: 220 });
            return { memories: thin, blocks };
        }
        const recent = state.records.slice(-3).map((item) => item.text);
        const selected = (0, memory_1.selectMemoryBlocks)(rawBlocks.map((item) => ({ ...item, text: (0, learn_1.memoryBlockBody)(item.text) })), [record.text, ...recent], {
            limit: 3,
            minScore: 0.12,
            maxChars: 160,
        });
        return { memories: selected.map((item) => item.text), blocks };
    }
    // ---------------------------------------------------------------- 主流程
    /**
     * 被 @ 但处于模型调用冷却时，在群里提示还剩多久。
     *
     * 只发本地短句，不调用模型；同一群按 aiCooldownNoticeIntervalSeconds 限流，
     * 避免有人连续 @ 时刷屏。
     */
    async sendCooldownNotice(session, state, remainingMs) {
        if (this.setting(session, 'aiCooldownNotice') === false)
            return;
        const gap = Math.max(0, Number(this.config.aiCooldownNoticeIntervalSeconds ?? 20)) * 1000;
        const now = this.now();
        if (gap > 0 && now - (state.lastCooldownNoticeAt || 0) < gap)
            return;
        const seconds = Math.max(1, Math.ceil(Math.max(0, remainingMs) / 1000));
        const template = String(this.config.aiCooldownNoticeText || '还在冷却，{seconds} 秒后再叫我。');
        const text = template
            .replace(/\{seconds\}/g, String(seconds))
            .replace(/\{minutes\}/g, String(Math.ceil(seconds / 60)));
        if (!text.trim())
            return;
        state.lastCooldownNoticeAt = now;
        try {
            if (typeof this.host.sendNotice === 'function') {
                await this.host.sendNotice(session, text);
            }
            else {
                await this.host.sendReply(session, text);
            }
            this.log('ai-cooldown-notice', { seconds, remainingMs }, session);
        }
        catch (error) {
            this.host.logger?.warn?.(`[ai] 冷却提示发送失败: ${String(error)}`);
        }
    }
    async handle(session) {
        const key = this.groupKey(session);
        if (!key)
            return;
        if (!this.resolveEnabled(session))
            return;
        if (String(session.userId) === String(session.bot?.selfId ?? ''))
            return;
        if (session.platform && !this.platformAllowed(session.platform))
            return;
        const state = this.state.get(key);
        const messageId = String(session.messageId ?? '');
        if (messageId && state.isDuplicate(`${session.platform}:${session.guildId}:${session.userId}:${messageId}`, this.now())) {
            return;
        }
        let record = messageId ? state.records.find((item) => item.id === messageId) : undefined;
        if (!record)
            record = (await this.record(session)) ?? undefined;
        if (!record)
            return;
        const traceId = newTraceId();
        this.emit('message.received', {
            traceId,
            groupId: String(session.guildId),
            userId: String(session.userId),
            messageId,
            at: record.at,
        });
        const mention = this.isMention(session, record);
        const ttlMs = Math.max(5, Math.min(180, Number(this.config.topicCacheTtlMinutes ?? 25))) * 60_000;
        const resolveTopicId = (rec) => {
            const cachedAnchors = this.memoryAnchorsCache.get(key)?.blocks || [];
            const memMatch = cachedAnchors.length ? (0, pools_1.matchMemory)(rec.text, cachedAnchors) : null;
            if (memMatch)
                return `mem:${memMatch.anchor.index}`;
            const eph = this.topicCache.matchSlot(key, rec, this.now(), ttlMs);
            return eph ? eph.id : 'misc';
        };
        // 收到 @机器人 时，若当前群存在主动攒批等待，立即取消并合并，由 @ 快回路径直接接管
        if (mention && this.burstCoordinator.has(key)) {
            const cancelled = this.burstCoordinator.cancel(key, 'mention-override');
            this.log('ai-burst', {
                event: 'cancel',
                reason: 'mention-override',
                burstCount: cancelled.burstMessages,
                waitedMs: cancelled.waitedMs,
            }, session);
        }
        // 主动攒批等待中：非 @ 消息走目标锁定续期判定（含黑盒失锁/改锁），不重复触发 decideTrigger
        if (!mention && this.burstCoordinator.has(key)) {
            const res = this.burstCoordinator.onIncoming(key, {
                record,
                session,
                recordTopicId: resolveTopicId(record),
                relock: () => {
                    const curTopicId = resolveTopicId(record);
                    const eph = this.topicCache.matchSlot(key, record, this.now(), ttlMs);
                    const cachedAnchors = this.memoryAnchorsCache.get(key)?.blocks || [];
                    const memMatch = cachedAnchors.length ? (0, pools_1.matchMemory)(record.text, cachedAnchors) : null;
                    const curTopicName = memMatch ? memMatch.anchor.category : (eph ? eph.name : '杂聊');
                    const nextTarget = (0, topic_cache_1.selectBurstTarget)({
                        records: state.records,
                        triggerRecord: record,
                        topicId: curTopicId,
                        topicName: curTopicName,
                        tagTopicOf: resolveTopicId,
                        now: this.now(),
                    });
                    return {
                        lockedUserId: nextTarget.lockedUserId,
                        lockedUserName: nextTarget.lockedUserName,
                        topicId: nextTarget.topicId,
                        topicName: nextTarget.topicName,
                        anchorTexts: nextTarget.anchorTexts,
                    };
                },
            });
            this.log('ai-burst', {
                event: res.action,
                reason: res.action === 'none' ? undefined : res.reason,
                nextWaitMs: res.action === 'extended' ? res.nextWaitMs : undefined,
                burstCount: res.action === 'extended' || res.action === 'flushed' ? res.burstMessages : undefined,
                lockEvent: res.action !== 'none' ? res.lockEvent : undefined,
                lockedUser: res.action !== 'none' && res.lockEvent ? (res.lockedUserId || '') : undefined,
            }, session);
            return;
        }
        const followupState = mention ? null : this.getFollowup(state, record, session);
        // 语义判断交给模型：窗口内同用户的普通消息直接进入生成，由模型决定接不接
        const followup = !!followupState;
        // 低成本对话反思触发检测（异步执行，绝不阻塞当前回复）
        this.maybeTriggerDialogueReflection(session, state, record, mention, followup);
        const threshold = Math.max(1, Number(this.setting(session, 'aiMessageThreshold') ?? 15));
        const decision = (0, trigger_1.decideTrigger)({
            mode: (this.setting(session, 'aiReplyMode') || 'hybrid'),
            counter: state.counter,
            threshold,
            probability: Number(this.setting(session, 'aiRandomReplyProbability') ?? 0.08),
            now: this.now(),
            lastAttemptAt: state.lastAttemptAt,
            minIntervalMs: Math.max(0, Number(this.setting(session, 'aiMinReplyIntervalSeconds') ?? 45)) * 1000,
            inFlight: state.inFlight,
            mention,
            followup,
            rng: this.rng,
            pseudoRandom: this.setting(session, 'aiPseudoRandom') !== false,
            randomBoost: state.randomBoost,
            pseudoRandomStep: Math.max(0, Number(this.setting(session, 'aiPseudoRandomStep') ?? 0.01)),
        });
        // 伪随机加成只由「随机掷骰」更新：冷却/阈值跳过时保持不变
        if (typeof decision.nextBoost === 'number')
            state.randomBoost = decision.nextBoost;
        this.log('ai-trigger', {
            fire: decision.fire,
            reason: decision.reason,
            counter: state.counter,
            threshold,
            mention,
            followup,
            prob: decision.effectiveProbability,
            boost: state.randomBoost,
            ctx: state.records.length,
        }, session);
        if (!decision.fire) {
            if (decision.reason === 'cooldown-mention') {
                await this.sendCooldownNotice(session, state, decision.remainingMs || 0);
            }
            return;
        }
        const burstEnabled = Boolean(this.setting(session, 'aiBurstEnabled'));
        if (burstEnabled && !mention && !followup) {
            const eph = this.topicCache.matchSlot(key, record, this.now(), ttlMs);
            const cachedAnchors = this.memoryAnchorsCache.get(key)?.blocks || [];
            const memMatch = cachedAnchors.length ? (0, pools_1.matchMemory)(record.text, cachedAnchors) : null;
            const topicId = memMatch ? `mem:${memMatch.anchor.index}` : (eph ? eph.id : 'misc');
            const topicName = memMatch ? memMatch.anchor.category : (eph ? eph.name : '杂聊');
            const target = (0, topic_cache_1.selectBurstTarget)({
                records: state.records,
                triggerRecord: record,
                topicId,
                topicName,
                tagTopicOf: resolveTopicId,
                now: this.now(),
            });
            const started = this.burstCoordinator.start({
                groupKey: key,
                session,
                record,
                decision,
                traceId,
                lockedUserId: target.lockedUserId,
                lockedUserName: target.lockedUserName,
                topicId: target.topicId,
                topicName: target.topicName,
                anchorTexts: target.anchorTexts,
            }, {
                initialWaitMs: Number(this.config.aiBurstInitialWaitMs ?? 5000),
                minWaitMs: Number(this.config.aiBurstMinWaitMs ?? 2000),
                decayFactor: Number(this.config.aiBurstDecayFactor ?? 0.7),
                maxTotalWaitMs: Number(this.config.aiBurstMaxTotalWaitMs ?? 12000),
                maxBurstMessages: Number(this.config.aiBurstMaxMessages ?? 5),
            }, (payload) => {
                if (state.inFlight) {
                    this.log('ai-burst', { event: 'skip-inflight', burstCount: payload.burstCount }, payload.session);
                    return;
                }
                this.log('ai-burst', {
                    event: 'flush',
                    reason: payload.flushReason,
                    burstCount: payload.burstCount,
                    waitMs: payload.totalWaitMs,
                    lockedUser: payload.lockedUserId,
                    topic: payload.topicName,
                }, payload.session);
                void this.executeReply(payload.session, payload.record, state, {
                    decision: payload.decision,
                    mention: false,
                    followup: false,
                    traceId: payload.traceId,
                    fromBurst: true,
                    burstPayload: payload,
                });
            });
            this.log('ai-burst', {
                event: 'start',
                initialWaitMs: started.initialWaitMs,
                maxTotalWaitMs: started.maxTotalWaitMs,
                lockedUser: target.lockedUserId,
                topic: target.topicName,
            }, session);
            return;
        }
        await this.executeReply(session, record, state, {
            decision,
            mention,
            followup,
            traceId,
            fromBurst: false,
        });
    }
    async executeReply(session, record, state, execCtx) {
        const key = this.groupKey(session);
        const { decision, mention, followup, traceId, fromBurst, burstPayload } = execCtx;
        const ttlMs = Math.max(5, Math.min(180, Number(this.config.topicCacheTtlMinutes ?? 25))) * 60_000;
        state.inFlight = true;
        state.lastAttemptAt = this.now();
        const startedAt = this.now();
        try {
            const allowPass = !mention;
            const memory = await this.loadMemoryContext(record, state, session);
            const contextRecords = this.clampContext(state.records);
            // 块级裁剪模式（默认）保留完整连续前缀吃满 KV Cache，仅取轻量语气/话题提示；关闭时回退旧分池筛选。
            const useChunkedPrefix = this.config.aiContextChunked !== false;
            const pools = this.poolContextEnabled
                ? (0, pools_1.selectContext)(contextRecords, memory.blocks, record, this.now(), {
                    recentKeep: 6,
                    relevant: 8,
                    max: this.contextWindow,
                    ephemeralMatcher: (r) => this.topicCache.matchSlot(key, r, this.now(), ttlMs),
                })
                : null;
            const promptRecords = (!useChunkedPrefix && pools) ? pools.records : contextRecords;
            if (pools && this.debugPrompt) {
                this.host.logger.info(`[ai-pools] counts=${pools.counts.join('/')} kept=${pools.records.length}/${contextRecords.length}`
                    + ` tone=${pools.current.tone} topic=${pools.current.topic} type=${pools.current.type}`);
            }
            const commonToolsBundle = typeof this.host.buildChatCommonTools === 'function'
                ? await this.host.buildChatCommonTools(session, record)
                : { tools: [], readToolsEnabled: false, funToolsEnabled: false };
            const commonTools = Array.isArray(commonToolsBundle)
                ? commonToolsBundle
                : (Array.isArray(commonToolsBundle?.tools) ? commonToolsBundle.tools : []);
            const readToolsEnabled = Boolean(!Array.isArray(commonToolsBundle) && commonToolsBundle?.readToolsEnabled);
            const funToolsEnabled = Boolean(!Array.isArray(commonToolsBundle) && commonToolsBundle?.funToolsEnabled);
            const baseAdminTools = typeof this.host.buildChatAdminTools === 'function'
                ? await this.host.buildChatAdminTools(session)
                : [];
            const isAdmin = baseAdminTools.length > 0;
            const intent = (0, intent_router_1.classifyIntent)({
                text: record.text,
                mention,
                followup,
                isAdmin,
                hasQuote: Boolean(record.quote?.id || record.quote?.text),
            });
            // 按角色稳定分层挂载：群主/管理员/主人对话直接挂载完整管理工具包，
            // 不再用脆弱的关键词正则门控，既根治「换个说法就找不到工具」，又保持同角色工具列表稳定不抖动。
            const scope = typeof this.host.memoryScopeOf === 'function'
                ? this.host.memoryScopeOf(session)
                : { kind: 'group', id: String(session.guildId || '') };
            const adminTools = isAdmin
                ? [
                    ...baseAdminTools,
                    {
                        name: 'save_memory',
                        description: '将管理员/群主/主人明确要求记住的重要信息（群规、约定、成员偏好、常用说明等）正式写入本群长期记忆库。仅在对方明确要求“记住某事”时调用；严禁未调用就口头声称已记进记忆库。',
                        parameters: {
                            type: 'object',
                            properties: {
                                content: { type: 'string', description: '需要记住的精炼内容（不超过 200 字）' },
                                category: { type: 'string', description: '可选分类，如 群规 / 约定 / 偏好 / 资料' },
                            },
                            required: ['content'],
                        },
                        timeoutMs: 10000,
                        execute: async (args) => {
                            const text = String(args?.content || '').trim().slice(0, 240);
                            const category = String(args?.category || '').trim().slice(0, 16);
                            if (!text)
                                return JSON.stringify({ ok: false, error: 'content 不能为空' });
                            if (typeof this.host.saveMemoryToFile !== 'function') {
                                return JSON.stringify({ ok: false, error: '当前环境未挂载记忆写入能力' });
                            }
                            try {
                                const label = category ? `手动录入 · ${category}` : undefined;
                                await this.host.saveMemoryToFile(String(session.userId || ''), text, scope, label);
                                return JSON.stringify({ ok: true, saved: text, category });
                            }
                            catch (err) {
                                return JSON.stringify({ ok: false, error: String(err?.message || err || 'save-memory-failed') });
                            }
                        },
                    },
                    {
                        name: 'summarize_memory',
                        description: '立即把本群尚未归纳或最近的聊天记录总结提炼为长期记忆并写入记忆库。仅在管理员/群主/主人明确要求归纳或总结记忆时调用。',
                        parameters: { type: 'object', properties: {} },
                        timeoutMs: 25000,
                        execute: async () => {
                            const res = await this.learnNow(session);
                            return JSON.stringify(res);
                        },
                    },
                    {
                        name: 'organize_memory',
                        description: '立即整理、合并与压缩本群已有的同类自动记忆（去重瘦身，不动手动录入记忆）。仅在管理员/群主/主人明确要求整理或压缩记忆时调用。',
                        parameters: { type: 'object', properties: {} },
                        timeoutMs: 25000,
                        execute: async () => {
                            const res = await this.organizeNow(session);
                            return JSON.stringify(res);
                        },
                    },
                ]
                : [];
            this.log('agent-intent', {
                intent: intent.intent,
                confidence: intent.confidence,
                reason: intent.reason,
                suggestMemory: intent.suggestMemoryTool,
                suggestAdmin: intent.suggestAdminTools,
            }, session);
            const hookCtx = {
                session,
                groupId: String(session.guildId),
                mode: 'reply',
                current: record,
                recent: state.records.slice(-12),
                intent: intent.intent,
                tone: pools?.current?.tone,
            };
            const styleSections = this.clampStyle(await this.hooks.collectSections(hookCtx));
            const personaOverride = await this.hooks.collectPersonaOverride(hookCtx);
            const searchToolsEnabled = this.config.aiWebSearchEnabled !== false
                && String(this.config.aiWebSearchMode || 'auto') !== 'off';
            const dailyLimit = Number(this.setting(session, 'aiDailyGroupTokenLimit') ?? this.config.aiDailyGroupTokenLimit ?? 0);
            const budget = this.budgetGuard.check(String(session.guildId), dailyLimit, this.now());
            if (budget.degraded && this.budgetGuard.shouldLogDegraded(String(session.guildId), this.now())) {
                this.host.logger?.warn?.(`[agent-budget] degraded guild=${session.guildId} used=${budget.usedTokens}/${budget.limitTokens}（当日超额，自动降级为无工具单轮模式）`);
            }
            const agenticMemoryEnabled = !budget.degraded
                && this.config.aiAgenticMemoryEnabled !== false
                && (this.config.enableMemory !== false || typeof this.host.getAgentStore === 'function');
            const memoryTools = agenticMemoryEnabled
                ? (0, agent_memory_1.createAgentMemoryTools)({
                    groupId: String(session.guildId || ''),
                    scope,
                    qqgmDb: typeof this.host.getQqgmDb === 'function' ? this.host.getQqgmDb() : null,
                    agentStore: typeof this.host.getAgentStore === 'function' ? this.host.getAgentStore() : null,
                    readMemoryFile: (sc) => this.host.readMemoryFile(sc),
                    recentRecords: state.records,
                    now: this.now,
                })
                : [];
            const applyFiltersPreservingAt = async (text) => {
                const { masked, tokens } = (0, qq_actions_1.protectAtTags)(text);
                const out = await this.hooks.applyFilters(masked, hookCtx);
                if (out == null)
                    return null;
                return (0, qq_actions_1.restoreAtTags)(out, tokens);
            };
            const executedTraces = [];
            const preferSendMessageTool = Boolean(fromBurst && this.setting(session, 'aiPreferSendMessageTool') !== false);
            const sendMessageEnabled = !budget.degraded && (preferSendMessageTool || commonTools.length > 0 || adminTools.length > 0);
            let visionImageRecordIds = [];
            const sendMessageHandle = sendMessageEnabled
                ? (0, qq_actions_1.createSendMessageTool)({
                    allowAtAll: isAdmin,
                    maxCalls: 3,
                    preferToolMode: preferSendMessageTool,
                    deliver: async ({ text: msgText, quoteId: msgQuoteId, allowAtAll: msgAllowAtAll }) => {
                        const cleanedPart = cleanReply(msgText, this.selfName);
                        if (!cleanedPart)
                            return { ok: false, error: '正文为空' };
                        // 防止模型绕过主输出护栏，直接用 send_message 发送未调工具的“嘴上假执行”消息
                        const claim = (0, action_guard_1.detectUnverifiedActionClaim)(cleanedPart, executedTraces);
                        if (claim.claimed) {
                            return {
                                ok: false,
                                error: `禁止未调工具声称已执行(${claim.actionKind})：请先调用 ${claim.requiredTools.join('/')} 真正执行并确认返回 ok=true，或如实说明无法执行/没有权限。`,
                            };
                        }
                        const filteredPart = await applyFiltersPreservingAt(cleanedPart);
                        if (filteredPart == null)
                            return { ok: false, error: '消息被输出过滤器拦截' };
                        const finalPart = clipReply(filteredPart, this.maxReplyChars);
                        if (!finalPart)
                            return { ok: false, error: '裁剪后正文为空' };
                        const quoteMode = (['smart', 'always', 'never', 'random'].includes(String(this.config.aiQuoteReplyMode || ''))
                            ? String(this.config.aiQuoteReplyMode)
                            : 'smart');
                        let explicitRecord = null;
                        if (msgQuoteId) {
                            const found = state.records.find((r) => !r.self && !r.command && String(r.id || '') === msgQuoteId);
                            if (found)
                                explicitRecord = found;
                            else
                                this.log('ai-reply-target', { ok: false, messageId: msgQuoteId, reason: 'unknown-message-id', viaTool: true }, session);
                        }
                        const qDec = (0, reply_target_1.decideQuoteTarget)({
                            mode: quoteMode,
                            replyText: finalPart,
                            records: state.records,
                            current: record,
                            explicitRecord,
                            viaTool: true,
                            lockedUserId: burstPayload?.lockedUserId,
                            mention,
                            visionImageRecordIds,
                        });
                        const partId = `self-${this.now()}-${Math.random().toString(36).slice(2, 6)}`;
                        const partQuote = qDec.shouldQuote && qDec.target && qDec.target.id !== record.id
                            ? {
                                id: String(qDec.target.id || ''),
                                userId: String(qDec.target.userId || ''),
                                name: String(qDec.target.name || record.name || ''),
                                text: String(qDec.target.text || '').slice(0, 200),
                                images: [],
                            }
                            : undefined;
                        this.recordSelf(session, finalPart, partId, partQuote);
                        const sendStartedAt = this.now();
                        try {
                            const forceNoQuote = !qDec.shouldQuote && quoteMode === 'random';
                            const finalQuoteId = qDec.shouldQuote ? qDec.quoteId : '';
                            const sendOpts = (finalQuoteId || msgAllowAtAll || forceNoQuote)
                                ? {
                                    ...(finalQuoteId ? { quoteId: finalQuoteId } : {}),
                                    ...(msgAllowAtAll ? { allowAtAll: true } : {}),
                                    ...(forceNoQuote ? { noQuote: true } : {}),
                                }
                                : undefined;
                            await this.host.sendReply(session, finalPart, sendOpts);
                            const sentAt = this.now();
                            this.emit('ai.reply.sent', {
                                traceId,
                                groupId: String(session.guildId),
                                ok: true,
                                replyTo: finalQuoteId || String(qDec.target?.id || ''),
                                replyTarget: qDec.reason === 'explicit' ? 'explicit' : (finalQuoteId ? 'smart' : 'direct'),
                                quoteReason: qDec.reason,
                                sendMs: sentAt - sendStartedAt,
                                e2eMs: sentAt - startedAt,
                                humanDelayMs: 0,
                                viaTool: true,
                                burstWaitMs: burstPayload?.totalWaitMs,
                                burstCount: burstPayload?.burstCount,
                                at: sentAt,
                            });
                            return { ok: true, sentText: finalPart };
                        }
                        catch (err) {
                            this.removeSelfRecord(session, partId);
                            return { ok: false, error: String(err?.message || err || 'send-failed') };
                        }
                    },
                })
                : null;
            const effectiveSearchToolsEnabled = !budget.degraded && searchToolsEnabled;
            const promptInput = {
                selfName: this.selfName,
                persona: personaOverride || this.personaPrompt,
                groupId: String(session.guildId),
                records: promptRecords,
                current: record,
                mention,
                followup,
                allowPass,
                memories: memory.memories,
                maxReplyChars: this.maxReplyChars,
                styleSections,
                webSearch: '',
                webSearchEnabled: effectiveSearchToolsEnabled,
                readToolsEnabled: !budget.degraded && readToolsEnabled,
                funToolsEnabled: !budget.degraded && funToolsEnabled,
                sendMessageEnabled,
                preferSendMessageTool,
                burstContext: burstPayload
                    ? {
                        count: burstPayload.burstCount,
                        waitMs: burstPayload.totalWaitMs,
                        lockedUserName: burstPayload.lockedUserName,
                        topicName: burstPayload.topicName,
                    }
                    : undefined,
                adminToolsEnabled: !budget.degraded && adminTools.length > 0,
                allowAtAll: isAdmin,
                agenticMemoryEnabled,
                tags: useChunkedPrefix ? undefined : pools?.tags,
                toneHint: pools?.toneHint,
                topicLine: pools?.topicLine,
                threadNotes: state.activeThreadNotes(this.now()),
            };
            const prompt = (0, prompt_1.buildReplyPrompt)(promptInput);
            if (this.debugPrompt) {
                this.host.logger.info(`[ai-debug] system=${prompt.system}\n[ai-debug] user=${prompt.user}`);
            }
            const visionBundle = await this.collectImagesWithSources(session, record, state);
            const images = visionBundle.images;
            visionImageRecordIds = visionBundle.photoRecordIds;
            const searchTools = effectiveSearchToolsEnabled ? this.buildSearchTools(session) : [];
            const allTools = [
                ...searchTools,
                ...memoryTools,
                ...(!budget.degraded ? commonTools : []),
                ...(sendMessageHandle ? [sendMessageHandle.tool] : []),
                ...(!budget.degraded ? adminTools : []),
            ];
            const result = allTools.length
                ? await (0, loop_1.runToolLoop)((req) => this.callModel(req, {
                    kind: 'reply',
                    traceId,
                    groupId: String(session.guildId),
                    trigger: decision.reason,
                }), {
                    system: prompt.system,
                    user: prompt.user,
                    images,
                    tools: allTools,
                    toolChoice: 'auto',
                    temperature: Number(this.config.aiTemperature ?? 0.8),
                    maxTokens: Number(this.config.aiMaxOutputTokens ?? 400),
                    maxRounds: Math.max(1, Math.min(5, Number(this.config.aiWebSearchMaxRounds ?? 3))),
                    deadlineMs: Math.max(4000, Math.min(30000, Number(this.config.aiWebSearchDeadlineMs ?? 12000))),
                    context: {
                        groupId: String(session.guildId),
                        userId: String(session.userId || ''),
                        traceId,
                        logger: this.host.logger,
                    },
                    onToolExecuted: (entry) => {
                        const toolOk = (0, action_guard_1.isToolTraceSucceeded)(entry);
                        let toolError = entry.error;
                        if (!toolOk && entry.ok && entry.resultSnippet && entry.resultSnippet.startsWith('{')) {
                            try {
                                const parsed = JSON.parse(entry.resultSnippet);
                                if (parsed && typeof parsed === 'object' && parsed.ok === false) {
                                    toolError = String(parsed.error || parsed.message || 'tool-returned-false').slice(0, 120);
                                }
                            }
                            catch {
                                toolError = 'tool-returned-false';
                            }
                        }
                        executedTraces.push({ ...entry, ok: toolOk, error: toolError });
                        const argsPreview = (() => {
                            try {
                                return JSON.stringify(entry.args || {}).slice(0, 100);
                            }
                            catch {
                                return '';
                            }
                        })();
                        this.log('ai-tool', {
                            tool: entry.name,
                            round: entry.round,
                            ok: toolOk,
                            durationMs: entry.durationMs,
                            resultChars: entry.resultChars,
                            args: argsPreview,
                            error: toolError,
                        }, session);
                    },
                })
                : await this.callModel({
                    system: prompt.system,
                    user: prompt.user,
                    images,
                    temperature: Number(this.config.aiTemperature ?? 0.8),
                    maxTokens: Number(this.config.aiMaxOutputTokens ?? 400),
                }, {
                    kind: 'reply',
                    traceId,
                    groupId: String(session.guildId),
                    trigger: decision.reason,
                });
            if (!result.ok) {
                this.log('ai-reply', {
                    ok: false,
                    error: result.error,
                    trigger: decision.reason,
                    latencyMs: this.now() - startedAt,
                }, session);
                return;
            }
            if (result.finishReason === 'length') {
                const cap = Number(this.config.aiMaxOutputTokens ?? 1500);
                this.host.logger?.warn?.(`[ai-budget] 输出触达 max_tokens=${cap}（思考 + 回答总上限），正文可能被截断；`
                    + `可在配置页调大 aiMaxOutputTokens | guild=${session.guildId ?? '?'}`);
            }
            let finalResult = result;
            let raw = String(finalResult.text || '').trim();
            const guardTools = [
                ...searchTools,
                ...memoryTools,
                ...(!budget.degraded ? commonTools : []),
                ...(!budget.degraded ? adminTools : []),
            ];
            const fallbackGuardText = (kind, canUseTool) => {
                if (kind === 'memory_save') {
                    return canUseTool
                        ? '未实际调用记忆写入工具，刚才没有写入记忆库（如需手动录入可发送 [memory] 内容）。'
                        : '当前没有写入长期记忆的权限，我并没有把它记进记忆库（如需录入请联系群主/管理员发送 [memory] 内容）。';
                }
                if (kind === 'memory_maintain' || kind === 'memory') {
                    return canUseTool
                        ? '未实际调用记忆整理工具执行操作（请直接发送 [memory] organize 或 [memory] summarize 触发）。'
                        : '当前没有整理长期记忆的权限，我并没有执行记忆整理或归纳操作。';
                }
                if (kind === 'memory_read') {
                    return '我本轮没有实际检索记忆库或历史聊天记录，刚才的说法不准确；需要我查的话请告诉我具体关键词。';
                }
                if (kind === 'web') {
                    return '我本轮没有实际调用联网搜索或网页读取工具，无法确认外部信息。';
                }
                if (kind === 'fun') {
                    return '未实际调用互动工具执行操作，请重试或检查是否开启了群娱乐设置。';
                }
                return canUseTool
                    ? '未实际调用群管工具执行操作（请使用对应指令或明确指定目标再试）。'
                    : '当前没有执行该群管操作的权限，我并没有执行任何操作。';
            };
            if (raw) {
                const claim = (0, action_guard_1.detectUnverifiedActionClaim)(raw, finalResult.traces || executedTraces);
                if (claim.claimed) {
                    const hasRequiredTool = claim.requiredTools.some((name) => guardTools.some((t) => t.name === name));
                    this.host.logger?.warn?.(`[agent-guard] 检测到嘴上声称执行(${claim.actionKind})但未调用工具(hasTool=${hasRequiredTool})，触发纠偏 | guild=${session.guildId ?? '?'}`);
                    if (hasRequiredTool) {
                        const retry = await (0, loop_1.runToolLoop)((req) => this.callModel(req, {
                            kind: 'reply',
                            traceId: `${traceId}-guard`,
                            groupId: String(session.guildId),
                            trigger: 'action-guard-retry',
                        }), {
                            system: `${prompt.system}\n\n【强制校验】你刚才的草稿回复声称已执行 ${claim.actionKind} 操作，但本轮实际并未成功调用对应工具（${claim.requiredTools.join(' / ')}）！请立即调用对应受控工具真正执行，再根据真实工具返回结果作答；若无法执行或没有权限，必须如实说明，严禁嘴上声称已执行。`,
                            user: `${prompt.user}\n\n（你刚才未调工具的草稿回复：${raw}）`,
                            tools: guardTools,
                            toolChoice: 'auto',
                            temperature: 0.2,
                            maxTokens: Number(this.config.aiMaxOutputTokens ?? 400),
                            maxRounds: 2,
                            deadlineMs: 8000,
                            context: {
                                groupId: String(session.guildId),
                                userId: String(session.userId || ''),
                                traceId: `${traceId}-guard`,
                                logger: this.host.logger,
                            },
                        });
                        if (retry.ok && retry.text) {
                            finalResult = retry;
                            raw = String(retry.text || '').trim();
                        }
                        const stillClaimed = (0, action_guard_1.detectUnverifiedActionClaim)(raw, finalResult.traces || []);
                        if (stillClaimed.claimed) {
                            raw = fallbackGuardText(stillClaimed.actionKind, true);
                        }
                    }
                    else {
                        raw = fallbackGuardText(claim.actionKind, false);
                    }
                }
            }
            const sentViaTool = sendMessageHandle ? sendMessageHandle.getSentTexts() : [];
            const finishToolSent = async () => {
                const lastSent = sentViaTool[sentViaTool.length - 1];
                this.resetActiveCounter(state, mention, followup);
                this.recordWorkingThread(state, record, lastSent, Array.isArray(finalResult?.traces) ? finalResult.traces : []);
                this.schedulePersist();
                this.log('ai-reply', {
                    ok: true,
                    trigger: decision.reason,
                    viaTool: true,
                    toolSentCount: sentViaTool.length,
                    terminatedByTool: Boolean(finalResult?.terminatedByTool),
                    burstWaitMs: burstPayload?.totalWaitMs,
                    burstCount: burstPayload?.burstCount,
                    humanDelayMs: 0,
                    latencyMs: this.now() - startedAt,
                    tokens: usageText(finalResult.usage),
                    preview: (0, text_1.truncate)(lastSent, 60),
                }, session);
                await this.hooks.runAfterReply({ ...hookCtx, text: lastSent });
            };
            if (sentViaTool.length > 0 && (preferSendMessageTool || !raw || PASS_RE.test(raw))) {
                await finishToolSent();
                return;
            }
            if (!raw || PASS_RE.test(raw)) {
                if (followup)
                    state.followup = null;
                state.lastPass = { userId: String(record.userId || ''), text: String(record.text || '').slice(0, 120), at: this.now() };
                this.resetActiveCounter(state, mention, followup);
                this.log('ai-pass', {
                    by: 'model',
                    trigger: decision.reason,
                    latencyMs: this.now() - startedAt,
                }, session);
                return;
            }
            // 模型可以用 <reply to="#索引"> 指定回复哪一条；不指定就默认当前消息
            const parsed = (0, reply_target_1.parseReplyTarget)(raw);
            if (!parsed.text || PASS_RE.test(parsed.text)) {
                if (sentViaTool.length > 0) {
                    await finishToolSent();
                    return;
                }
                if (followup)
                    state.followup = null;
                state.lastPass = { userId: String(record.userId || ''), text: String(record.text || '').slice(0, 120), at: this.now() };
                this.resetActiveCounter(state, mention, followup);
                this.log('ai-pass', {
                    by: 'model',
                    trigger: decision.reason,
                    latencyMs: this.now() - startedAt,
                }, session);
                return;
            }
            const resolved = (0, reply_target_1.resolveReplyTarget)(prompt.indexMap, record, parsed.index);
            if (parsed.explicit && !resolved.valid) {
                this.log('ai-reply-target', {
                    ok: false,
                    index: parsed.index,
                    reason: resolved.reason,
                }, session);
            }
            let finalRaw = parsed.text;
            let targetRecord = resolved.record;
            let targetExplicit = parsed.explicit && resolved.valid;
            if (result.degradedFromTools && this.shouldReviseWithSearch(finalRaw)) {
                const revisedSearch = await this.webSearch(record, session, true);
                if (revisedSearch) {
                    const revisedInput = { ...promptInput, webSearch: revisedSearch };
                    const revisedUser = `${(0, prompt_1.buildUserPrompt)(revisedInput)}\n\n你刚才的回答是：「${(0, text_1.truncate)(finalRaw, 120)}」。现在补上了联网搜索结果，请根据结果重写最终回复；不要提“刚才/搜索/系统”，直接给答案。`;
                    const revised = await this.callModel({
                        system: prompt.system,
                        user: revisedUser,
                        images,
                        temperature: Number(this.config.aiTemperature ?? 0.8),
                        maxTokens: Number(this.config.aiMaxOutputTokens ?? 400),
                    }, {
                        kind: 'reply',
                        traceId,
                        groupId: String(session.guildId),
                        trigger: 'revise',
                    });
                    if (revised.ok && revised.text) {
                        const revisedParsed = (0, reply_target_1.parseReplyTarget)(revised.text);
                        if (revisedParsed.text && !PASS_RE.test(revisedParsed.text)) {
                            const revisedResolved = (0, reply_target_1.resolveReplyTarget)(prompt.indexMap, record, revisedParsed.index);
                            if (revisedParsed.explicit && !revisedResolved.valid) {
                                this.log('ai-reply-target', {
                                    ok: false,
                                    index: revisedParsed.index,
                                    reason: revisedResolved.reason,
                                    phase: 'revise',
                                }, session);
                            }
                            finalRaw = revisedParsed.text;
                            targetRecord = revisedResolved.record;
                            targetExplicit = revisedParsed.explicit && revisedResolved.valid;
                            this.log('web-search', { ok: true, revised: true, query: (0, websearch_1.buildSearchQuery)(record.text) }, session);
                        }
                    }
                }
            }
            const cleaned = cleanReply(finalRaw, this.selfName);
            if (!cleaned) {
                this.resetActiveCounter(state, mention, followup);
                return;
            }
            const renderStartedAt = this.now();
            const filtered = await applyFiltersPreservingAt(cleaned);
            if (filtered == null) {
                this.resetActiveCounter(state, mention, followup);
                this.log('ai-pass', {
                    by: 'filter',
                    trigger: decision.reason,
                    latencyMs: this.now() - startedAt,
                }, session);
                return;
            }
            const finalText = clipReply(filtered, this.maxReplyChars);
            if (!finalText || sentViaTool.includes(finalText)) {
                this.resetActiveCounter(state, mention, followup);
                return;
            }
            const quoteMode = (['smart', 'always', 'never', 'random'].includes(String(this.config.aiQuoteReplyMode || ''))
                ? String(this.config.aiQuoteReplyMode)
                : 'smart');
            const qDec = (0, reply_target_1.decideQuoteTarget)({
                mode: quoteMode,
                replyText: finalText,
                records: state.records,
                current: record,
                explicitRecord: targetExplicit ? targetRecord : null,
                viaTool: false,
                lockedUserId: burstPayload?.lockedUserId,
                mention,
                visionImageRecordIds: result.degradedToText ? [] : visionImageRecordIds,
            });
            const effectiveTarget = qDec.target || targetRecord;
            const quoteId = qDec.shouldQuote ? qDec.quoteId : '';
            const replyTargetLabel = qDec.reason === 'explicit'
                ? 'explicit'
                : (quoteId ? 'smart' : 'current');
            const renderedAt = this.now();
            this.emit('ai.reply.rendered', {
                traceId,
                groupId: String(session.guildId),
                chars: finalText.length,
                replyTo: String(effectiveTarget.id || ''),
                replyTarget: replyTargetLabel,
                quoteReason: qDec.reason,
                at: renderedAt,
                renderedMs: Math.max(0, renderedAt - renderStartedAt),
                totalMs: renderedAt - startedAt,
            });
            const selfId = `self-${this.now()}-${Math.random().toString(36).slice(2, 6)}`;
            // 只有实际引用或回复历史里的另一条时才写入引用，避免每条自身发言都重复当前消息
            const quote = qDec.shouldQuote && effectiveTarget && effectiveTarget.id !== record.id
                ? {
                    id: String(effectiveTarget.id || ''),
                    userId: String(effectiveTarget.userId || ''),
                    name: String(effectiveTarget.name || record.name || ''),
                    text: String(effectiveTarget.text || '').slice(0, 200),
                    images: [],
                }
                : undefined;
            // 拟人延迟（黑盒）：攒批触发已完成前置等待，不再叠加旧版 2–6 秒拟人延迟；
            // 非攒批路径从收到消息算起，总回复时长落在 2–6 秒（已耗费的模型/渲染时间会抵扣）。
            const humanDelayMs = fromBurst
                ? 0
                : Math.max(0, AI_HUMAN_DELAY_MIN_MS
                    + Math.round(Math.random() * (AI_HUMAN_DELAY_MAX_MS - AI_HUMAN_DELAY_MIN_MS))
                    - (this.now() - startedAt));
            if (humanDelayMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, humanDelayMs));
            }
            // 先写入上下文再发送：发送等待期间用户追问，也能看到这句；失败再撤回
            this.recordSelf(session, finalText, selfId, quote);
            const sendStartedAt = this.now();
            let sendError = null;
            try {
                const sendOpts = (quoteId || isAdmin)
                    ? { ...(quoteId ? { quoteId } : {}), ...(isAdmin ? { allowAtAll: true } : {}) }
                    : undefined;
                await this.host.sendReply(session, finalText, sendOpts);
            }
            catch (error) {
                sendError = error;
                this.removeSelfRecord(session, selfId);
                throw error;
            }
            finally {
                const sentAt = this.now();
                this.emit('ai.reply.sent', {
                    traceId,
                    groupId: String(session.guildId),
                    ok: !sendError,
                    replyTo: String(effectiveTarget.id || ''),
                    replyTarget: replyTargetLabel,
                    quoteReason: qDec.reason,
                    sendMs: sentAt - sendStartedAt,
                    e2eMs: sentAt - startedAt,
                    humanDelayMs,
                    error: sendError ? String(sendError.message || sendError) : undefined,
                    at: sentAt,
                });
            }
            this.resetActiveCounter(state, mention, followup);
            if (mention)
                this.startFollowup(state, record);
            else if (followup && state.followup)
                this.bumpFollowup(state, record);
            this.recordWorkingThread(state, record, finalText, Array.isArray(finalResult?.traces) ? finalResult.traces : []);
            this.schedulePersist();
            this.log('ai-reply', {
                ok: true,
                trigger: decision.reason,
                latencyMs: this.now() - startedAt,
                humanDelayMs,
                images: images.length,
                degradedToText: !!result.degradedToText,
                chars: finalText.length,
                replyTo: String(effectiveTarget.id || ''),
                replyTarget: replyTargetLabel,
                quoteReason: qDec.reason,
                tokens: usageText(result.usage) || undefined,
                preview: finalText.slice(0, 60),
            }, session);
            await this.hooks.runAfterReply({ ...hookCtx, text: finalText });
        }
        catch (error) {
            this.log('ai-reply', {
                ok: false,
                error: String(error?.message || error),
                trigger: decision.reason,
            }, session);
        }
        finally {
            state.inFlight = false;
            this.schedulePersist();
        }
    }
    /** 清洗外部文本，移除控制符与换行，防止跨轮工作记忆带入提示词注入 */
    sanitizeThreadField(text, maxChars = 48) {
        return String(text || '')
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, maxChars);
    }
    /** 从外部不可信工具（web_search / read_webpage）中仅提取结构化字段（query / title / url），绝不直接截取网页正文 */
    extractStructuredToolSummary(trace) {
        const name = String(trace?.name || '');
        const args = trace?.args || {};
        const rawSnippet = String(trace?.resultSnippet || '');
        const urls = [];
        const pushUrl = (u) => {
            const clean = String(u || '').trim().replace(/[),.;]+$/, '');
            if (/^https?:\/\//i.test(clean) && urls.length < 2 && !urls.includes(clean))
                urls.push(clean);
        };
        if (args.url)
            pushUrl(String(args.url));
        for (const m of rawSnippet.match(/https?:\/\/[^\s"'<>)\]}]+/g) || [])
            pushUrl(m);
        if (name === 'web_search' || name === 'read_webpage') {
            let title = '';
            try {
                const parsed = JSON.parse(rawSnippet);
                if (typeof parsed?.title === 'string')
                    title = parsed.title;
                else if (Array.isArray(parsed?.results) && parsed.results[0]?.title)
                    title = String(parsed.results[0].title);
            }
            catch {
                const mTitle = /(?:"title"|标题)\s*[:：]\s*"?([^"\n,，]{2,40})/.exec(rawSnippet);
                if (mTitle)
                    title = mTitle[1];
            }
            const queryHint = this.sanitizeThreadField(String(args.query || args.url || ''), 36);
            const titleHint = this.sanitizeThreadField(title, 36);
            const summary = titleHint
                ? `${name}(${queryHint || '检索'}) 命中标题「${titleHint}」`
                : `${name}(${queryHint || '检索'}) 已返回外部结果`;
            return { summary, urls };
        }
        // 内部受控工具（search_memory / search_history / get_user_risk_summary）：同样只留精简结构化摘要
        const argHint = this.sanitizeThreadField(String(args.query || args.keyword || args.topic || args.user_id || ''), 36);
        let countHint = '';
        try {
            const parsed = JSON.parse(rawSnippet);
            const n = parsed?.count ?? parsed?.items?.length ?? parsed?.messages?.length;
            if (Number.isFinite(Number(n)))
                countHint = `命中 ${Number(n)} 条`;
        }
        catch { /* ignore */ }
        return {
            summary: `${name}(${argHint || '查询'})${countHint ? `：${countHint}` : '：已完成'}`,
            urls,
        };
    }
    /** 提炼本轮工具结论/链接与未完事项写入跨轮对话线程（放 user 尾部，不破坏前缀缓存） */
    recordWorkingThread(state, record, replyText, traces) {
        const now = this.now();
        const expiresAt = now + 30 * 60_000;
        const usefulTools = new Set(['web_search', 'read_webpage', 'search_memory', 'search_history', 'get_user_risk_summary']);
        const hitTraces = (traces || []).filter((t) => t && t.ok && usefulTools.has(String(t.name || '')));
        if (hitTraces.length) {
            const urls = [];
            const parts = [];
            for (const t of hitTraces.slice(-2)) {
                const item = this.extractStructuredToolSummary(t);
                for (const u of item.urls) {
                    if (urls.length < 2 && !urls.includes(u))
                        urls.push(u);
                }
                if (item.summary)
                    parts.push(item.summary);
            }
            if (parts.length) {
                state.pushThreadEntry({
                    kind: 'tool',
                    userId: record.userId,
                    summary: parts.join('；').slice(0, 140),
                    urls,
                    at: now,
                    expiresAt,
                });
            }
        }
        const cleanReplyText = this.sanitizeThreadField(replyText, 90);
        if (/(等下|稍后|下一步|要不要继续|需要我再|我给你找|发给你|先看这个|还有个)/.test(cleanReplyText)) {
            const urls = (String(replyText || '').match(/https?:\/\/[^\s"'<>)\]}]+/g) || []).slice(0, 2);
            state.pushThreadEntry({
                kind: 'pending',
                userId: record.userId,
                summary: `上轮回复「${cleanReplyText}」`,
                urls,
                at: now,
                expiresAt,
            });
        }
    }
    /** 对话纠错/误跳过追问异步反思：带限流、source=reflection 隔离与防重写护栏 */
    maybeTriggerDialogueReflection(session, state, record, mention, followup) {
        const groupId = String(session?.guildId || '');
        if (!groupId)
            return;
        const lastBot = [...state.records].reverse().find((r) => r.self && r.text)?.text || '';
        const quotedBotReply = record.quote?.userId && record.quote.userId === String(session?.selfId || '')
            ? record.quote.text
            : (record.quote?.name && record.quote.name === this.selfName ? record.quote.text : '');
        const signal = (0, reflection_1.detectDialogueReflectionSignal)({
            text: record.text,
            userId: record.userId,
            mention,
            followup,
            quotedBotReply,
            lastBotReply: lastBot,
            lastPass: state.lastPass,
            now: this.now(),
        });
        if (!signal)
            return;
        if (signal.trigger === 'pass_followup')
            state.lastPass = null;
        if (!this.dialogueReflectionLimiter.allow(groupId, this.now()))
            return;
        void (async () => {
            try {
                const res = await (0, reflection_1.reflectOnDialogue)((req) => this.callModel(req, { kind: 'reflection', groupId, trigger: signal.trigger }), { groupId, signal, model: String(this.config.aiMemoryModel || this.config.aiModel || '') || undefined });
                if (!res.ok || !res.shouldRemember || !res.note)
                    return;
                const scope = typeof this.host.memoryScopeOf === 'function'
                    ? this.host.memoryScopeOf(session)
                    : { kind: 'group', id: groupId };
                const qqgmDb = typeof this.host.getQqgmDb === 'function' ? this.host.getQqgmDb() : null;
                const label = `对话反思 · ${res.category}`;
                if (qqgmDb?.memory?.add) {
                    // 若同分类下已有被纠正的旧反思，先软失效
                    try {
                        qqgmDb.memory.supersedeSimilar?.(scope, res.note, { category: res.category, threshold: 0.56 });
                    }
                    catch { /* ignore */ }
                    const added = qqgmDb.memory.add(scope, {
                        content: res.note,
                        label,
                        category: res.category,
                        confidence: 0.65,
                        source: 'reflection',
                    });
                    if (!added)
                        return;
                }
                else {
                    const agentStore = typeof this.host.getAgentStore === 'function'
                        ? this.host.getAgentStore()
                        : null;
                    const added = agentStore?.addReflection?.({
                        groupId,
                        category: res.category,
                        label,
                        content: res.note,
                        trigger: signal.trigger,
                    });
                    if (!added)
                        return;
                }
                this.emit('memory.updated', { groupId, source: 'reflection', trigger: signal.trigger });
                this.emit('agent.updated', { groupId, source: 'reflection', trigger: signal.trigger });
                this.host.logger?.info?.(`[agent-reflection] 对话反思已沉淀(${signal.trigger}) guild=${groupId}: ${res.note}`);
            }
            catch (err) {
                this.host.logger?.warn?.(`[agent-reflection] 对话反思异常: ${String(err?.message || err)}`);
            }
        })();
    }
    /** 发事件到 SDK 总线；监听器异常不能影响回复。 */
    emit(event, payload) {
        try {
            this.host.events?.emit?.(event, payload);
        }
        catch { /* ignore */ }
    }
    getMemoryProvider() {
        if (this.memoryProvider)
            return this.memoryProvider;
        const cfg = this.config || {};
        const rawMemProvider = String(cfg.memoryLearnProvider ?? '').trim();
        const memProvider = rawMemProvider && rawMemProvider !== 'inherit' ? rawMemProvider : '';
        const memBaseUrl = String(cfg.memoryLearnBaseUrl ?? '').trim();
        const memApiKey = String(cfg.memoryLearnApiKey ?? '').trim();
        if (!memProvider && !memBaseUrl && !memApiKey) {
            return this.provider;
        }
        const memModel = String(cfg.memoryLearnModel ?? '').trim();
        this.memoryProvider = new provider_1.ChatProvider({
            ...cfg,
            aiProvider: memProvider || cfg.aiProvider,
            aiBaseUrl: memBaseUrl || cfg.aiBaseUrl,
            aiApiKey: memApiKey || cfg.aiApiKey,
            aiModel: memModel || cfg.aiModel,
        }, this.host.logger);
        return this.memoryProvider;
    }
    /**
     * 统一模型调用入口：测量 model_ms、归一化 usage/失败原因，并发 ai.request.start/end。
     * 所有 provider.chat 调用都应走这里，监控插件才能覆盖成功/失败/重试。
     */
    async callModel(request, meta = {}) {
        const startedAt = this.now();
        const traceId = String(meta.traceId || newTraceId());
        const callId = `${traceId}-${String(meta.kind || 'reply')}-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
        const kind = String(meta.kind || 'reply');
        const groupId = String(meta.groupId || '');
        const model = String(request?.model || this.config.aiModel || '');
        this.emit('ai.request.start', {
            traceId,
            callId,
            kind,
            groupId,
            trigger: meta.trigger,
            model,
            at: startedAt,
        });
        const activeProvider = kind === 'memory' ? this.getMemoryProvider() : this.provider;
        let result;
        try {
            result = await activeProvider.chat(request);
        }
        catch (error) {
            const endedAt = this.now();
            this.emit('ai.request.end', {
                traceId,
                callId,
                kind,
                groupId,
                trigger: meta.trigger,
                model,
                startedAt,
                endedAt,
                modelMs: endedAt - startedAt,
                status: 'error',
                errorKind: 'exception',
                error: String(error?.message || error),
                retries: 0,
            });
            throw error;
        }
        const endedAt = this.now();
        if (result?.usage) {
            this.budgetGuard.recordUsage(groupId, result.usage, endedAt);
        }
        this.emit('ai.request.end', {
            traceId,
            callId,
            kind,
            groupId,
            trigger: meta.trigger,
            model: String(result?.model || model),
            startedAt,
            endedAt,
            modelMs: endedAt - startedAt,
            usage: result?.usage,
            finishReason: result?.finishReason,
            status: result?.ok ? 'ok' : 'error',
            errorKind: result?.ok ? undefined : classifyModelFailure(result),
            error: result?.ok ? undefined : result?.error,
            retries: Number(result?.retries || 0) + (result?.degradedToText ? 1 : 0),
            degradedToText: !!result?.degradedToText,
        });
        return result;
    }
    /** 供外部插件（如私聊插件）复用同一个模型 provider。 */
    chat(request) {
        return this.callModel(request, {
            kind: 'private',
            groupId: String(request?.groupId || request?.scopeId || ''),
            traceId: request?.traceId,
            trigger: 'private',
        });
    }
    /** 群内长时间没人说话时，生成一条主动话题：带时间/季节、最近上下文、相关记忆和联网结果。 */
    async idleTopic(groupId) {
        const session = { guildId: groupId, isDirect: false, platform: 'onebot' };
        const hookCtx = { session, groupId, mode: 'reply' };
        let sections = [];
        let personaOverride = null;
        try {
            sections = this.clampStyle(await this.hooks.collectSections(hookCtx));
            personaOverride = await this.hooks.collectPersonaOverride(hookCtx);
        }
        catch { /* ignore */ }
        // 最近上下文：优先 onebot:<群号>，兼容其它 platform
        let state = this.state.peek(`onebot:${groupId}`);
        if (!state) {
            for (const [key, value] of this.state.entries()) {
                if (key.endsWith(`:${groupId}`)) {
                    state = value;
                    break;
                }
            }
        }
        const records = state ? state.records.slice(-12) : [];
        const contextText = records
            .map((record) => (0, prompt_1.renderRecordLine)(record, this.selfName))
            .join('\n');
        const lastAt = records.length ? Number(records[records.length - 1].at) || 0 : 0;
        const gapMinutes = lastAt ? Math.max(0, Math.round((this.now() - lastAt) / 60000)) : 0;
        const contextLabel = gapMinutes
            ? `【最近聊天】（最后一条 ${gapMinutes} 分钟前）`
            : '【最近聊天】';
        // 相关记忆：用最近几句话做查询；没有上下文就取最近两条
        let memories = [];
        try {
            const scope = typeof this.host.memoryScopeOf === 'function'
                ? this.host.memoryScopeOf(session)
                : { kind: 'group', id: groupId };
            const content = await this.host.readMemoryFile(scope);
            const blocks = (0, memory_1.splitMemoryBlocks)(content)
                .map((item) => ({ ...item, text: (0, learn_1.memoryBlockBody)(item.text) }))
                .filter((item) => item.text);
            const queryTexts = records.slice(-4).map((record) => record.text).filter(Boolean);
            const selected = queryTexts.length
                ? (0, memory_1.selectMemoryBlocks)(blocks, queryTexts, { limit: 3, minScore: 0.12, maxChars: 140 })
                : blocks.slice(-2);
            memories = selected.map((item) => item.text);
        }
        catch { /* ignore */ }
        // 联网：用最近一句做 query；没有上下文就问今天的热点
        let searchSection = '';
        if (this.config.aiIdleTopicWebSearch !== false) {
            const lastText = records.length ? String(records[records.length - 1].text || '') : '';
            const cleanLast = lastText
                .replace(/\[[^\]]{1,16}\]/g, ' ')
                .replace(/[图片表情视频语音文件]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            const seed = cleanLast.length >= 4 ? cleanLast : '今天有什么热点话题';
            try {
                searchSection = await this.webSearch({ text: seed }, session, true);
            }
            catch { /* ignore */ }
        }
        const nowText = formatNowText(new Date(this.now()));
        // 复用与 reply 完全一致的静态跨群 system 前缀，直接命中已有 KV Cache
        const searchToolsEnabled = this.config.aiWebSearchEnabled !== false
            && String(this.config.aiWebSearchMode || 'auto') !== 'off';
        const agenticMemoryEnabled = this.config.aiAgenticMemoryEnabled !== false
            && (this.config.enableMemory !== false || typeof this.host.getAgentStore === 'function');
        const idleSystem = (0, prompt_1.buildSystemPrompt)({
            selfName: this.selfName,
            persona: personaOverride || this.personaPrompt,
            groupId,
            records: [],
            current: { id: 'idle', userId: '', name: '', text: '', images: [], mentions: [], atBot: false, self: false, at: this.now() },
            mention: false,
            followup: false,
            allowPass: false,
            memories: [],
            maxReplyChars: this.maxReplyChars,
            styleSections: sections,
            webSearchEnabled: searchToolsEnabled,
            agenticMemoryEnabled,
        });
        const idleUser = [
            `【暖场任务】当前群号：${groupId}；现在是 ${nowText}。`,
            '群里已经很久没人说话了。请主动抛一个轻松、具体、能接话的话题，一句话。',
            contextText ? `${contextLabel}\n${contextText}` : '',
            memories.length ? `【相关记忆】\n${memories.map((item) => `- ${item}`).join('\n')}` : '',
            searchSection,
            '要求：',
            '- 优先接着最近聊天里的话题或梗往下说；没有可接的，再结合当前时间、季节和记忆找话题；',
            '- 不要提与现在时间、季节不符的内容（按上面给出的日期判断，不要凭印象说夏天/冬天）；',
            '- 联网结果只在确实相关时参考，不相关就忽略，不要编造新闻；',
            '- 不要问“在吗”，不要提“很久没人说话”，不要自我介绍；',
            '现在只输出一条主动话题正文。',
        ].filter(Boolean).join('\n');
        const result = await this.callModel({
            system: idleSystem,
            user: idleUser,
            temperature: Number(this.config.aiTemperature ?? 0.8),
            maxTokens: Math.min(300, Number(this.config.aiMaxOutputTokens ?? 400)),
        }, { kind: 'idle', groupId, trigger: 'idle' });
        if (!result.ok || !result.text)
            return '';
        const raw = String(result.text).trim();
        if (!raw || PASS_RE.test(raw))
            return '';
        return clipReply(cleanReply(raw, this.selfName), this.maxReplyChars)
            .replace(/\[表情[:：][^\]]*\]/g, '')
            .trim();
    }
    /** 返回某群最近 N 条群聊记录，供 AI 管控等模块读取上下文。 */
    getRecentGroupRecords(groupId, limit = 8) {
        const state = this.state.peek(String(groupId || ''));
        if (!state || !Array.isArray(state.records))
            return [];
        return state.records.slice(-Math.max(1, limit));
    }
    /** 暴露给群管 AI 等同进程子模块复用主插件的 provider + 监控埋点。 */
    async callModelForSubmodule(request, meta) {
        return this.callModel(request, meta);
    }
    async runModelToolLoop(options, meta) {
        return (0, loop_1.runToolLoop)((req) => this.callModel(req, meta), options);
    }
    /** 为大模型构造 `web_search` 与 `read_webpage` 工具（零额外 Key，跨模型通用）。 */
    buildSearchTools(session) {
        const cacheMinutes = Math.max(0, Number(this.config.aiWebSearchCacheMinutes ?? 10));
        const maxPerHour = Math.max(0, Number(this.config.aiWebSearchMaxPerHour ?? 30));
        const apiKey = String(this.config.aiApiKey || '');
        const baseUrl = String(this.config.aiBaseUrl || '');
        const getCache = (key) => {
            if (cacheMinutes <= 0)
                return null;
            const hit = this.searchCache.get(key);
            if (hit && this.now() - hit.at < cacheMinutes * 60_000)
                return hit.section;
            return null;
        };
        const setCache = (key, value) => {
            if (cacheMinutes <= 0)
                return;
            this.searchCache.set(key, { at: this.now(), section: value });
            if (this.searchCache.size > 200) {
                const oldest = this.searchCache.keys().next().value;
                if (oldest)
                    this.searchCache.delete(oldest);
            }
        };
        const checkQuota = (groupId) => {
            if (maxPerHour <= 0)
                return null;
            const now = this.now();
            const list = (this.searchRate.get(groupId) || []).filter((t) => now - t < 3600_000);
            if (list.length >= maxPerHour) {
                this.log('web-search', { ok: false, reason: 'rate-limited', limit: maxPerHour }, session);
                return `本群本小时搜索次数已达上限（${maxPerHour}次），请直接根据已有知识回答。`;
            }
            list.push(now);
            this.searchRate.set(groupId, list);
            return null;
        };
        const tools = [
            (0, web_search_1.createWebSearchTool)({
                apiKey,
                baseUrl,
                maxResults: Number(this.config.aiWebSearchMaxResults ?? 5),
                timeoutMs: Number(this.config.aiWebSearchTimeoutMs ?? 4500),
                fetchImpl: this.fetchImpl,
                checkQuota,
                getCache,
                setCache,
            }),
        ];
        if (this.config.aiPageReadEnabled !== false) {
            tools.push((0, read_webpage_1.createReadWebpageTool)({
                apiKey,
                baseUrl,
                githubToken: String(this.config.aiGitHubToken || ''),
                timeoutMs: Number(this.config.aiPageReadTimeoutMs ?? 6000),
                maxChars: Math.min(6000, Number(this.config.aiPageReadMaxChars ?? 3600)),
                fetchImpl: this.fetchImpl,
                getCache,
                setCache,
            }));
        }
        return tools;
    }
    /** 需要时调用 DeepSeek Search API；失败/不支持/没结果都返回空串，继续普通回复。 */
    async webSearch(record, session, force = false) {
        if (this.config.aiWebSearchEnabled === false)
            return '';
        const mode = (this.config.aiWebSearchMode || 'auto');
        if (mode === 'off')
            return '';
        const text = String(record.text || '');
        if (!force && !(0, websearch_1.shouldWebSearch)(text, mode))
            return '';
        const query = (0, websearch_1.buildSearchQuery)(text);
        if (!query)
            return '';
        const now = this.now();
        if (this.searchUnsupportedUntil > now)
            return '';
        const groupId = String(session?.guildId || '');
        // 先查缓存：命中缓存不消耗搜索配额
        const cacheMinutes = Math.max(0, Number(this.config.aiWebSearchCacheMinutes ?? 10));
        const cacheKey = `${String(this.config.aiBaseUrl || '')}|${query}`;
        if (cacheMinutes > 0) {
            const hit = this.searchCache.get(cacheKey);
            if (hit && now - hit.at < cacheMinutes * 60_000)
                return hit.section;
        }
        const maxPerHour = Math.max(0, Number(this.config.aiWebSearchMaxPerHour ?? 30));
        if (maxPerHour > 0) {
            const list = (this.searchRate.get(groupId) || []).filter((t) => now - t < 3600_000);
            if (list.length >= maxPerHour) {
                const resetIn = Math.max(1, Math.ceil((list[0] + 3600_000 - now) / 1000));
                this.log('web-search', {
                    ok: false,
                    reason: 'rate-limit',
                    limit: maxPerHour,
                    resetIn,
                    groupId,
                }, session);
                return '';
            }
            list.push(now);
            this.searchRate.set(groupId, list);
        }
        const startedAt = this.now();
        const outcome = await (0, websearch_1.fetchWebSearch)({
            query,
            apiKey: String(this.config.aiApiKey || ''),
            baseUrl: String(this.config.aiBaseUrl || 'https://api.deepseek.com'),
            maxResults: Number(this.config.aiWebSearchMaxResults ?? 5),
            timeoutMs: Number(this.config.aiWebSearchTimeoutMs ?? 4000),
            maxChars: 1800,
        }, this.fetchImpl);
        if (!outcome.ok) {
            // 400/401/403/404 通常意味着这个 API 不支持 Search；10 分钟内不再重试
            if (/^http-(400|401|403|404)$/.test(outcome.reason || '')) {
                this.searchUnsupportedUntil = now + 10 * 60_000;
            }
            this.log('web-search', {
                ok: false,
                reason: outcome.reason,
                query,
                latencyMs: this.now() - startedAt,
            }, session);
            return '';
        }
        if (cacheMinutes > 0) {
            this.searchCache.set(cacheKey, { at: now, section: outcome.section || '' });
            if (this.searchCache.size > 100) {
                const oldest = this.searchCache.keys().next().value;
                if (oldest)
                    this.searchCache.delete(oldest);
            }
        }
        this.log('web-search', {
            ok: true,
            results: outcome.results?.length || 0,
            query,
            latencyMs: this.now() - startedAt,
        }, session);
        return outcome.section || '';
    }
    /** 模型自己都说不知道/搜不了时，补一次搜索再重写；只在不认识的问题上多一次调用。 */
    shouldReviseWithSearch(raw) {
        if (this.config.aiWebSearchEnabled === false)
            return false;
        if (String(this.config.aiWebSearchMode || 'auto') === 'off')
            return false;
        return /(不知道|记不清|记不准|记不牢|不敢乱说|说岔|没法上网|查不了|搜不了|没有联网|无法联网|不确定|不太清楚|分不清|瞎猜)/.test(raw);
    }
    /** 渲染合并转发里的单条节点正文（支持文本/图片/表情/卡片/嵌套转发，不再一刀切替成 [图片]） */
    formatForwardNodeContent(node) {
        if (Array.isArray(node?.message)) {
            const segs = [];
            for (const seg of node.message) {
                const type = String(seg?.type || '').toLowerCase();
                const data = seg?.data || {};
                if (type === 'text')
                    segs.push(String(data.text ?? ''));
                else if (type === 'image' || type === 'img')
                    segs.push('[图片]');
                else if (type === 'face' || type === 'mface')
                    segs.push('[表情]');
                else if (type === 'at')
                    segs.push(`@${String(data.name || data.qq || '某人')}`);
                else if (type === 'json' || type === 'xml' || type === 'share' || type === 'card') {
                    segs.push((0, text_1.parseCardPayload)(String(data.data ?? data.content ?? ''), data));
                }
                else if (type === 'forward' || type === 'node') {
                    segs.push('[合并转发]');
                }
                else if (type === 'record' || type === 'audio')
                    segs.push('[语音]');
                else if (type === 'video')
                    segs.push('[视频]');
                else if (type === 'file')
                    segs.push('[文件]');
            }
            return segs.join(' ').replace(/\s+/g, ' ').trim();
        }
        let raw = String(node?.content ?? node?.raw_message ?? node?.message ?? '');
        if (!raw)
            return '';
        raw = raw.replace(/\[CQ:(json|xml|share),([^\]]*)\]/gi, (chunk) => {
            const dataMatch = /(?:^|,)data=([^,\]]+)/i.exec(chunk);
            let payload = dataMatch ? dataMatch[1] : '';
            try {
                payload = decodeURIComponent(payload);
            }
            catch { /* ignore */ }
            return ` ${(0, text_1.parseCardPayload)(payload)} `;
        });
        raw = raw.replace(/\[CQ:image,[^\]]*\]/gi, ' [图片] ');
        raw = raw.replace(/\[CQ:(?:face|mface|sticker),[^\]]*\]/gi, ' [表情] ');
        raw = raw.replace(/\[CQ:at,[^\]]*qq=(\d+)[^\]]*\]/gi, ' @$1 ');
        raw = raw.replace(/\[CQ:(?:forward|node),[^\]]*\]/gi, ' [合并转发] ');
        raw = raw.replace(/\[CQ:[^\]]+\]/gi, ' ');
        return raw.replace(/\s+/g, ' ').trim();
    }
    /** 读取合并转发的子消息，压成一行行文本；读不到就返回空串。 */
    async readForwards(session, forwards) {
        if (this.config.aiReadForwardMessage === false)
            return '';
        if (!Array.isArray(forwards) || !forwards.length)
            return '';
        const limit = Math.max(1, Math.min(50, Number(this.config.aiForwardMaxNodes ?? 20)));
        const onebot = this.host.getOneBotApi(session);
        if (!onebot?.getForwardMsg)
            return '';
        const blocks = [];
        for (const item of forwards.slice(0, 3)) {
            const id = String(item?.id || '').trim();
            if (!id)
                continue;
            try {
                const data = await onebot.getForwardMsg(id);
                const messages = Array.isArray(data?.messages) ? data.messages
                    : (Array.isArray(data?.message) ? data.message : (Array.isArray(data) ? data : []));
                for (const node of messages.slice(0, limit)) {
                    const sender = String(node?.sender?.card || node?.sender?.nickname || node?.nickname || node?.name || '').trim();
                    const text = this.formatForwardNodeContent(node);
                    if (!text)
                        continue;
                    blocks.push(`${sender ? `${sender}: ` : ''}${(0, text_1.truncate)(text, 220)}`);
                }
            }
            catch (error) {
                this.log('forward', { ok: false, error: String(error) }, session);
            }
        }
        if (!blocks.length)
            return '';
        this.log('forward', { ok: true, nodes: blocks.length }, session);
        return blocks.join('\n');
    }
    recentImageSources(state, record, maxAgeMs = 120000) {
        const cutoff = Number(record.at) - maxAgeMs;
        const candidates = state.records
            .filter((item) => (!item.self
            && item.id !== record.id
            && item.userId === record.userId
            && item.images.length > 0
            && Number(item.at) >= cutoff))
            .slice(-4)
            .reverse();
        const out = [];
        for (const item of candidates) {
            for (const image of item.images) {
                out.push({ recordId: String(item.id || ''), image });
            }
        }
        return out;
    }
    async collectImagesWithSources(session, record, state) {
        if (this.config.aiEnableImageRecognition === false)
            return { images: [], photoRecordIds: [] };
        const maxCount = Math.max(0, Number(this.config.aiImageMaxCount ?? 2));
        if (!maxCount)
            return { images: [], photoRecordIds: [] };
        const own = record.images.length ? record.images : this.host.extractImages(session);
        // 用户常见的“先发图，再单独 @ 一句”：当前消息没有图，回看同一用户最近 2 分钟内的图
        const fallbackSources = own.length ? [] : this.recentImageSources(state, record);
        const fallback = fallbackSources.map((s) => s.image);
        let quoted = record.quote
            ? (record.quote.images?.length ? record.quote.images : this.host.extractImages(session?.quote))
            : [];
        // 引用消息里没解析到图（常见于 quote 只带 messageId）：用 get_msg 回查一次
        if (!quoted.length && record.quote?.id && typeof this.host.fetchQuotedImages === 'function') {
            quoted = await this.host.fetchQuotedImages(session, record.quote);
        }
        const items = (0, vision_1.pickImages)([...own, ...fallback], quoted, maxCount);
        if (!items.length)
            return { images: [], photoRecordIds: [] };
        const dataUrls = await (0, vision_1.resolveImages)(items, (ref) => this.host.resolveImage(ref, session), { maxCount, budgetMs: Number(this.config.aiImageBudgetMs ?? 6000) });
        if (!dataUrls.length)
            return { images: [], photoRecordIds: [] };
        const idSet = new Set();
        const pushId = (id) => {
            const s = String(id || '').trim();
            if (s && !s.startsWith('local-') && !s.startsWith('self-'))
                idSet.add(s);
        };
        if (own.some((img) => img && img.sticker !== true))
            pushId(record.id);
        for (const s of fallbackSources) {
            if (s.image && s.image.sticker !== true)
                pushId(s.recordId);
        }
        if (quoted.some((img) => img && img.sticker !== true))
            pushId(record.quote?.id);
        return { images: dataUrls, photoRecordIds: [...idSet] };
    }
    async collectImages(session, record, state) {
        return (await this.collectImagesWithSources(session, record, state)).images;
    }
    /**
     * 供外部插件（qqgm-private）复用：把一条私聊消息（含引用消息）里的图片解析成 data URL。
     * 支持当前消息图片 + session.quote 图片 + 仅带 messageId 时的 get_msg 回查。
     */
    async resolveSessionImages(session) {
        if (this.config.aiEnableImageRecognition === false)
            return [];
        const maxCount = Math.max(0, Number(this.config.aiImageMaxCount ?? 2));
        if (!maxCount)
            return [];
        let own = [];
        try {
            own = this.host.extractImages(session) || [];
        }
        catch {
            own = [];
        }
        let quoted = [];
        if (session?.quote) {
            try {
                quoted = this.host.extractImages(session.quote) || [];
            }
            catch {
                quoted = [];
            }
            const quoteId = String(session.quote?.id ?? session.quote?.messageId ?? session.quote?.message_id ?? '').trim();
            if (!quoted.length && quoteId && typeof this.host.fetchQuotedImages === 'function') {
                try {
                    quoted = await this.host.fetchQuotedImages(session, { id: quoteId }) || [];
                }
                catch {
                    quoted = [];
                }
            }
        }
        const items = (0, vision_1.pickImages)(own, quoted, maxCount);
        if (!items.length)
            return [];
        return (0, vision_1.resolveImages)(items, (ref) => this.host.resolveImage(ref, session), { maxCount, budgetMs: Number(this.config.aiImageBudgetMs ?? 6000) });
    }
    /**
     * 供外部插件（qqgm-private）复用：完整渲染消息正文、卡片/小程序、引用原文与合并转发内容。
     */
    async renderSession(session) {
        const rendered = await (0, text_1.renderMessage)(session, async (qq) => String(qq || ''), { selfId: String(session?.bot?.selfId ?? session?.selfId ?? '') });
        const forwardText = await this.readForwards(session, rendered.forwards || []);
        const quoteText = String(rendered.quote?.text || '').trim();
        const quoteWho = String(rendered.quote?.name || '').trim();
        const quoteId = String(rendered.quote?.id || '').trim();
        return {
            text: rendered.text,
            plain: rendered.plain,
            quoteText,
            quoteWho,
            quoteId,
            forwardText,
            hasImages: rendered.images.length > 0 || Boolean(rendered.quote?.images?.length),
            hasQuote: Boolean(rendered.quote),
            hasForwards: rendered.forwards.length > 0 || Boolean(forwardText),
        };
    }
    platformAllowed(platform) {
        const list = Array.isArray(this.config.platformFilter) ? this.config.platformFilter : ['onebot'];
        return list.includes(platform);
    }
    log(event, data, session) {
        const extra = Object.entries(data)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${key}=${typeof value === 'string' ? JSON.stringify(value) : value}`)
            .join(' ');
        this.host.logger.info(`[${event}] ${extra} | platform=${session?.platform ?? '?'} user=${session?.userId ?? '?'} guild=${session?.guildId ?? '?'}`);
    }
    /** 供指令/调试使用 */
    displayNameFor(session, qq) {
        return this.names.display(session, qq);
    }
    clear() {
        this.state.clear();
        this.names.clear();
        this.flushPersistedState();
    }
}
exports.AiEngine = AiEngine;
