"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.QQGroupManagerService = void 0;
const koishi_1 = require("koishi");
const node_path_1 = __importDefault(require("node:path"));
const node_fs_1 = __importDefault(require("node:fs"));
const { AiEngine } = require("./ai/engine");
const { getSharedAiHooks } = require("./ai/hooks");
const { getAiRuntimeFacade } = require("./ai/runtime");
const { getSdkFacade } = require("./ai/sdk");
const { SqliteMemoryStore } = require("./memory/sqlite-store");
const { findGroupRule } = require("./core/group-rule");
const {
    execDeleteMessage,
    execEssenceMessage,
    execGroupPoke,
    execGroupWholeBan,
    execGuildKick,
    execGuildMute,
    execMessageReaction,
    execSendGroupNotice,
    execSendLike,
    execSetGroupCard,
    execSetGroupName,
    execSetGroupSpecialTitle,
    fetchEssenceMessages,
    fetchGroupHonorInfo,
    fetchGroupInfo,
    fetchGroupMembers,
    fetchGroupNotices,
    fetchGroupShutList,
    filterGroupMembers,
} = require("./core/guild-actions");
const {
    createFunCooldownState,
    createQqAdminExtraTools,
    createQqFunTools,
    createQqReadTools,
    parseAtSegments,
} = require("./ai/tools/qq-actions");
const {
    KickApprovalStore,
    parseApprovalCommand,
    parseApprovalReplyText,
} = require("./ai/moderation/approval");
const {
    evaluateModerationWithAi,
    matchModerationContextNotes,
    shouldScreenWithAi,
} = require("./ai/moderation/engine");
const { splitMemoryBlocks } = require("./ai/memory");
const { memoryBlockBody, memoryBlockCategory } = require("./ai/learn");
const { computeUserRiskSummary } = require("./ai/agent/risk-feedback");
const { parseUndoCommand, parseRecallCommand, planRollbackActions } = require("./ai/agent/rollback");
const { ReflectionRateLimiter, reflectOnRevokedDecision } = require("./ai/agent/reflection");
const { BuiltinAgentStore } = require("./ai/agent/builtin-store");
let PLUGIN_VERSION = 'unknown';
try {
    PLUGIN_VERSION = require('../package.json').version || 'unknown';
}
catch { /* ignore */ }

/**
 * 记忆列表分页（纯函数，便于测试）。
 *
 * 第 1 页是最新的 5 条，页码越大越往前翻 —— 因为人最常看的就是刚记下的内容。
 *
 * @param {string[]} blocks 记忆块，按文件顺序（旧 → 新）
 * @param {string|number} [rawPage] 用户传入的页码，缺省为 1
 * @param {number} [pageSize] 每页条数，默认 5
 * @returns {{page:number, totalPages:number, pageSize:number, items:Array<{seq:number,text:string}>}}
 */
function paginateMemoryList(blocks, rawPage, pageSize = 5) {
    const size = Math.max(1, Math.floor(pageSize) || 5);
    const list = Array.isArray(blocks) ? blocks : [];
    const totalPages = Math.max(1, Math.ceil(list.length / size));
    const parsed = parseInt(String(rawPage ?? '').trim(), 10);
    const page = Math.min(totalPages, Math.max(1, Number.isFinite(parsed) ? parsed : 1));
    // 从末尾往前取：第 1 页 = 最新的 size 条
    const end = list.length - (page - 1) * size;
    const start = Math.max(0, end - size);
    const items = list.slice(start, end).map((text, i) => ({ seq: start + i + 1, text }));
    return { page, totalPages, pageSize: size, items };
}

/** 解析“提醒/定时”文本；返回 { at, content } 或 null。纯函数，便于测试。 */
function parseReminderText(rawText, now = Date.now()) {
    let text = String(rawText || '')
        .replace(/<at\b[^>]*\/?>/gi, ' ')
        .replace(/\[CQ:at,[^\]]+\]/gi, ' ')
        .replace(/^\s*\[bot\]\s*/i, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!text || !/(提醒|定时|叫我)/.test(text))
        return null;
    let at = null;
    let timeMatch = '';
    const rel = text.match(/(半|一|两|二|\d+)\s*(秒钟?|分钟?|小时|钟头)\s*(?:之后|以后|后)/);
    if (rel) {
        const raw = rel[1];
        const num = raw === '半' ? 0.5 : raw === '一' ? 1 : (raw === '两' || raw === '二' ? 2 : Number(raw));
        if (!Number.isFinite(num) || num <= 0)
            return null;
        const ms = /秒/.test(rel[2]) ? num * 1000 : (/小时|钟头/.test(rel[2]) ? num * 3600000 : num * 60000);
        at = now + ms;
        timeMatch = rel[0];
    }
    else {
        const abs = text.match(/(今天|明天|后天)?\s*(早上|上午|中午|下午|晚上|夜里)?\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2})?\s*分?/);
        if (!abs)
            return null;
        const dayWord = abs[1] || '';
        const period = abs[2] || '';
        let hour = Number(abs[3]);
        const minute = abs[4] === undefined ? 0 : Number(abs[4]);
        if (!Number.isFinite(hour) || hour > 23 || minute > 59)
            return null;
        if (period === '下午' || period === '晚上' || period === '夜里') {
            if (hour < 12)
                hour += 12;
        }
        else if (period === '中午') {
            if (hour < 11)
                hour += 12;
        }
        else if (period === '早上' || period === '上午') {
            if (hour === 12)
                hour = 0;
        }
        const date = new Date(now);
        date.setSeconds(0, 0);
        date.setHours(hour, minute, 0, 0);
        const offset = dayWord === '明天' ? 1 : (dayWord === '后天' ? 2 : 0);
        if (offset)
            date.setDate(date.getDate() + offset);
        else if (date.getTime() <= now + 30000) {
            if (dayWord === '今天')
                return null;
            date.setDate(date.getDate() + 1);
        }
        at = date.getTime();
        timeMatch = abs[0];
    }
    let content = text.replace(timeMatch, ' ')
        .replace(/^(?:请|麻烦|帮我|帮忙)?\s*(?:提醒我?|定个?时(?:提醒)?|叫我|记得)\s*/, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    content = content.replace(/^[，,。:：\s]+/, '').trim();
    if (!content)
        content = '该做你之前说的事了';
    return { at, content };
}
class QQGroupManagerService extends koishi_1.Service {
    ctx;
    config;
    _logger;
    unauthorizedMuteAttempts = new Map();
    repeatStates = new Map();
    pendingJoinRequests = new Map();
    pendingJoinRequestFlags = new Map();
    violationRecords = new Map();
    _imageDataUrlCache = new Map();
    /** 定时提醒：id -> reminder */
    _reminders = new Map();
    /** 定时提醒：id -> timer */
    _reminderTimers = new Map();
    /** 群空闲话题：groupId -> timer */
    _idleTimers = new Map();
    /** 上次主动话题时间：groupId -> ts */
    _lastIdleTopicAt = new Map();
    /** 记忆库写锁：串行化「读整档→改→整写」，防止并发写互相覆盖 */
    _memoryWriteLock = Promise.resolve();
    _memoryStore = null;
    /** databaseBackend=qqgm-sqlite 但服务缺失时只提示一次 */
    _dbBackendWarned = false;
    /** 词库是否已从配置同步到统一库 */
    _dbWordsSynced = false;
    /** 待审入群申请的落盘去抖定时器 */
    _pendingJoinSaveTimer = null;
    /** 待审单落盘串行化（防止 dispose 与去抖写同时进行） */
    _pendingJoinWriteChain = Promise.resolve();
    /** 待审单落盘 helper */
    runPendingJoinWriteLocked(task) {
        const run = this._pendingJoinWriteChain.then(() => task());
        this._pendingJoinWriteChain = run.then(() => undefined, () => undefined);
        return run;
    }
    /** 安全读取布尔配置（字段缺失/未定义时返回默认值） */
    cfgBool(key, def) {
        const v = this.config ? this.config[key] : undefined;
        return typeof v === 'boolean' ? v : def;
    }
    /** 事件里的操作者 QQ（踢人事件用） */
    eventOperatorId(session) {
        return String((session && (session.operatorId || session.userId)) || '');
    }
    /**
     * 把任意形态的 ID 归一成纯数字 QQ 号，便于比较。
     * 兼容 'onebot:12345'、12345（number）、'12345'。
     * selfId 取自 session.bot.selfId（session.selfId 在 Koishi 里通常不存在）。
     */
    normalizeQqForCompare(value) {
        const raw = String(value ?? '').trim();
        if (!raw)
            return '';
        const tail = raw.includes(':') ? raw.slice(raw.lastIndexOf(':') + 1) : raw;
        const digits = tail.replace(/\D/g, '');
        return digits || '';
    }
    /** bot 自身 QQ */
    selfQqForCompare(session) {
        return this.normalizeQqForCompare(session?.bot?.selfId ?? session?.selfId);
    }
    /**
     * 求「被移出群聊的人」的 QQ，并标记身份是否可确证。
     *
     * 字段语义（Koishi onebot）：
     * - `session.targetId` 存在时，就是被移出的人，最可信；
     * - `session.userId` 在移出事件里通常是**操作者**（bot 自己踢人时就是 bot），
     *   只有没有 targetId 时才退而用它，且仅当它与操作者不同（=当时是被踢者）才可采信；
     * - 永远排除 bot 自己。
     *
     * 返回 `{ id, certain }`。`certain=false` 表示只是猜测，宁可漏记也不误拉黑。
     */
    resolveRemovedMemberId(session) {
        const rawTarget = this.normalizeQqForCompare(session?.targetId);
        if (rawTarget)
            return { id: rawTarget, certain: true };
        const id = this.normalizeQqForCompare(session?.userId);
        if (!id)
            return { id: '', certain: false };
        const operator = this.normalizeQqForCompare(this.eventOperatorId(session));
        if (id === operator && operator !== this.selfQqForCompare(session))
            return { id: '', certain: false };
        return { id, certain: false };
    }
    /** 踢人后记入黑名单（供自动踢人/手动踢人复用） */
    async recordKickToBlacklist(session, qq) {
        if (!this.cfgBool('banRecordOnKick', true))
            return;
        if (!this.resolveBlacklistEnabled(session))
            return;
        const id = String(qq || '').trim();
        if (!/^\d{5,12}$/.test(id))
            return;
        const r = await this.addToBlacklist(session, id, '');
        this._logger.info(`[ban] 踢出后${r.ok ? '已加入' : '未加入'}黑名单 qq=${id} | ${this.sessionTag(session)}`);
        if (r.ok) {
            try {
                await session.send(this.styleText(`已将 ${id} 加入黑名单`));
            }
            catch { /* 忽略发送失败 */ }
        }
    }
    /**
     * 群成员被移出 → 记入本群黑名单。
     *
     * 只在「明确判定为被踢」时记录。历史 bug：原先写的是
     * `if (session.subtype && session.subtype !== 'passive') return;`，
     * subtype 缺失（undefined）时会继续往下走，把**主动退群**的人也当被踢记进黑名单，
     * 并且会误用 session.userId（可能是踢人者/事件消费者）。
     * 现在改为白名单式判定：只有 subtype === 'passive' 才处理。
     */
    async handleMemberRemoved(session) {
        if (!this.isPlatformAllowed(session.platform))
            return;
        if (!session.guildId)
            return;
        // 需求：只对「被踢」拉黑，主动退群永远不拉黑。
        // 判定采用白名单：subtype 必须是明确的被动踢出语义。
        // 主动退群（leave/quit）与缺失/未知值一律不记录——
        // 宁可漏记被踢者（可由 [ban] 手动补），也绝不误拉黑主动退群的人。
        const subtype = String(session.subtype ?? '').toLowerCase();
        const kicked = subtype === 'passive' || subtype === 'kick';
        if (!kicked) {
            const who = this.normalizeQqForCompare(session.targetId || session.userId) || '未知';
            const reason = subtype === 'leave' || subtype === 'quit'
                ? '主动退群'
                : `subtype=${subtype || '缺失'}，无法确证为被踢`;
            this._logger.info(`[ban] 不拉黑：${reason} qq=${who} | ${this.sessionTag(session)}`);
            return;
        }
        const self = this.selfQqForCompare(session);
        const operator = this.normalizeQqForCompare(this.eventOperatorId(session));
        const resolved = this.resolveRemovedMemberId(session);
        const qq = resolved.id;
        // bot 自己被踢：不记录（原判断用 session.selfId，取不到值导致 bot 可能把自己拉黑）
        if (qq && self && qq === self) {
            this._logger.info(`[ban] bot 自身被移出群聊，不记黑名单 | ${this.sessionTag(session)}`);
            return;
        }
        // 没能确证被踢者身份时，只记日志不写黑名单，避免误拉黑
        if (!qq || (!resolved.certain && operator && operator !== self)) {
            this._logger.warn(`[ban] 无法确证被踢者（targetId 缺失且 userId 落在操作者上），已跳过记录以免误拉黑 | ${this.sessionTag(session)}`);
            return;
        }
        this._logger.info(`[ban] 检测到踢人事件 被踢者=${qq} 操作者=${operator || '未知'} 来源=${resolved.certain ? 'targetId' : 'userId'} | ${this.sessionTag(session)}`);
        await this.recordKickToBlacklist(session, qq);
    }
    /**
     * 有人入群 → 比对黑名单，命中则踢出并提示。
     */
    async handleMemberAdded(session) {
        if (!this.isPlatformAllowed(session.platform))
            return;
        if (!session.guildId)
            return;
        if (!this.cfgBool('banKickOnJoin', true))
            return;
        if (!this.resolveBlacklistEnabled(session))
            return;
        const qq = String(session.targetId || session.userId || '').trim();
        if (!/^\d{5,12}$/.test(qq))
            return;
        if (!(await this.isBlacklisted(session, qq)))
            return;

        const onebot = this.getOneBotApi(session);
        const groupId = this.toGroupId(session);
        if (!onebot?.setGroupKick || groupId == null) {
            this._logger.warn(`[ban] 命中黑名单 qq=${qq} 但缺少踢人接口 | ${this.sessionTag(session)}`);
            return;
        }
        try {
            await onebot.setGroupKick(groupId, Number(qq), true);
            await session.send(this.styleText('已将黑名单成员移除群聊。'));
            this._logger.info(`[ban] 入群命中黑名单，已踢出 qq=${qq} | ${this.sessionTag(session)}`);
        }
        catch (e) {
            this._logger.warn(`[ban] 踢出黑名单成员失败 qq=${qq}: ${String(e)}`);
        }
    }
    constructor(ctx, config) {
        super(ctx, 'nestimQqGroupManager', true);
        this.ctx = ctx;
        this.config = config;
        this._logger = ctx.logger('nestim-qq-group-manager');
        this.kickApprovals = new KickApprovalStore();
        this.aiModerationCooldown = new Map();
        this.aiModerationPending = new Map();
        this.aiModerationTimers = new Map();
        this.aiModerationGroupPending = new Map();
        this.aiModerationGroupTimers = new Map();
        this.reflectionLimiter = new ReflectionRateLimiter(6);
        this.builtinAgentStore = new BuiltinAgentStore(ctx.baseDir || process.cwd());
        ctx.on('dispose', () => {
            for (const timer of this.aiModerationTimers.values()) clearTimeout(timer);
            this.aiModerationTimers.clear();
            this.aiModerationPending.clear();
            for (const timer of this.aiModerationGroupTimers.values()) clearTimeout(timer);
            this.aiModerationGroupTimers.clear();
            this.aiModerationGroupPending.clear();
        });
        const autoUpholdTimer = setInterval(() => {
            try {
                const store = this.getAgentStore();
                const n = store?.autoUpholdPending?.(24 * 3600_000);
                if (n > 0)
                    this._logger.info(`[agent] 自动确认 ${n} 条已过宽限期的历史决策为 upheld`);
                const pruned = store?.pruneMessages?.(30);
                if (pruned > 0)
                    this._logger.info(`[agent] 清理 ${pruned} 条超过 30 天的持久化历史消息`);
            }
            catch { /* ignore */ }
        }, 3600_000);
        if (typeof autoUpholdTimer.unref === 'function')
            autoUpholdTimer.unref();
        ctx.on('dispose', () => clearInterval(autoUpholdTimer));
        // 进程级共享钩子：主插件重载后仍是同一个对象，外部插件注册的钩子不会丢。
        const sharedHooks = getSharedAiHooks(this._logger);
        this.ai = new AiEngine(this, { hooks: sharedHooks });
        // Koishi 的 Service 注册在插件 fork 作用域，兄弟插件的 inject 拿不到；
        // 额外把扩展点挂到 root，外部插件运行时探测即可。
        //
        // 关键：hooks 与 runtime 都必须是「进程级稳定对象」。主插件单独重载
        // 时不能换成新对象，否则 meme / chat-style / private 手里的旧引用会
        // 指向已销毁的实例：新引擎看不到它们的钩子（表情包不发、风格段丢失），
        // 私聊还会继续用旧配置和旧引擎。
        try {
            const hooks = sharedHooks;
            const facade = getAiRuntimeFacade();
            facade.bind(this);
            const sdk = getSdkFacade();
            this.sdk = sdk;
            this.events = sdk.events;
            sdk.bind(this);
            ctx.root.set('qqgmAiHooks', hooks);
            ctx.root.set('qqgmAiRuntime', facade);
            ctx.root.set('qqgmSdk', sdk);
            this._logger.info(`[sdk] v${sdk.version} 已挂载（events / storage / telemetry / hooks v${hooks.version}）`);
            ctx.on('dispose', () => {
                try {
                    sdk.unbind(this);
                    facade.unbind(this);
                    // 只有当前没有新实例接管时才撤掉对外暴露：旧实例的 dispose
                    // 可能晚于新实例的 bind，此时不能把新指针清掉。
                    if (facade.current)
                        return;
                    if (ctx.root.get('qqgmAiHooks') === hooks)
                        ctx.root.set('qqgmAiHooks', undefined);
                    if (ctx.root.get('qqgmAiRuntime') === facade)
                        ctx.root.set('qqgmAiRuntime', undefined);
                }
                catch { /* ignore */ }
            });
        }
        catch (error) {
            this._logger.warn(`[aiHooks] 暴露到 root 失败: ${String(error)}`);
        }
        this._logger.info(`[qqgm] v${PLUGIN_VERSION} 已加载 | ai=single-call+pass | ctx=${this.config.aiContextWindow || 30}`);
        ctx.on('message', (session) => this.handleGroupModeration(session));
        ctx.on('guild-member-request', (session) => this.handleGuildMemberRequest(session));
        // 被踢出群（含群主/管理员踢人）→ 记入本群黑名单
        ctx.on('guild-member-deleted', (session) => {
            this.handleMemberRemoved(session).catch((e) => this._logger.warn(`处理退群事件失败: ${String(e)}`));
        });
        // 入群 → 比对黑名单
        ctx.on('guild-member-added', (session) => {
            this.handleMemberAdded(session).catch((e) => this._logger.warn(`处理入群事件失败: ${String(e)}`));
        });
        // 启动即恢复上次未处理的待审入群申请（重启不再丢单），并清掉已过期编号
        try {
            this.loadPendingJoinRequests();
        }
        catch (error) {
            this._logger.warn(`[join-review] 恢复待审单失败: ${String(error)}`);
        }
        try {
            this.loadReminders();
        }
        catch (error) {
            this._logger.warn(`[reminder] 恢复待审提醒失败: ${String(error)}`);
        }
        ctx.on('dispose', () => this.disposeSchedulers());
    }
    /** 外部插件扩展点：提示词风格段 + 输出过滤（接口版本见 AiHookRegistry.version） */
    get aiHooks() {
        return this.ai ? this.ai.hooks : null;
    }
    reminderFilePath() {
        const base = (this.ctx && this.ctx.baseDir) || process.cwd();
        return node_path_1.default.join(base, 'data', 'qqgm-reminders.json');
    }
    loadReminders() {
        const file = this.reminderFilePath();
        if (!node_fs_1.default.existsSync(file))
            return;
        const list = JSON.parse(node_fs_1.default.readFileSync(file, 'utf8'));
        if (!Array.isArray(list))
            return;
        for (const item of list) {
            if (!item || !item.id || !item.groupId || !item.userId || !Number.isFinite(Number(item.at)))
                continue;
            this._reminders.set(item.id, item);
            this.scheduleReminder(item);
        }
        this._logger.info(`[reminder] 恢复 ${this._reminders.size} 条待提醒`);
    }
    saveReminders() {
        try {
            const file = this.reminderFilePath();
            node_fs_1.default.mkdirSync(node_path_1.default.dirname(file), { recursive: true });
            node_fs_1.default.writeFileSync(file, JSON.stringify([...this._reminders.values()], null, 2));
        }
        catch (error) {
            this._logger.warn(`[reminder] 保存失败: ${String(error)}`);
        }
    }
    clearReminderTimer(id) {
        const timer = this._reminderTimers.get(id);
        if (timer)
            clearTimeout(timer);
        this._reminderTimers.delete(id);
    }
    scheduleReminder(reminder) {
        this.clearReminderTimer(reminder.id);
        const delay = Math.max(0, Number(reminder.at) - Date.now());
        const max = 2147483647;
        const timer = setTimeout(() => {
            if (delay > max) {
                this.scheduleReminder(reminder);
                return;
            }
            this.fireReminder(reminder.id).catch((error) => this._logger.warn(`[reminder] 触发失败 ${reminder.id}: ${String(error)}`));
        }, Math.min(delay, max));
        timer.unref?.();
        this._reminderTimers.set(reminder.id, timer);
    }
    async fireReminder(id) {
        const reminder = this._reminders.get(id);
        if (!reminder)
            return;
        this._reminders.delete(id);
        this.clearReminderTimer(id);
        this.saveReminders();
        const bots = this.ctx?.bots || [];
        const bot = bots.find((b) => b.platform === 'onebot' && b.status !== 'offline')
            || bots.find((b) => b.platform === 'onebot')
            || bots[0];
        if (!bot) {
            this._logger.warn(`[reminder] 没有可用 bot，跳过 ${id}`);
            return;
        }
        try {
            await bot.sendMessage(reminder.groupId, [koishi_1.h.at(reminder.userId), koishi_1.h.text(` ${reminder.text}`)], reminder.groupId);
            this._logger.info(`[reminder] sent ${id} group=${reminder.groupId} user=${reminder.userId}`);
        }
        catch (error) {
            this._logger.warn(`[reminder] 发送失败 ${id}: ${String(error)}`);
        }
    }
    addReminder(reminder) {
        this._reminders.set(reminder.id, reminder);
        this.saveReminders();
        this.scheduleReminder(reminder);
    }
    formatReminderTime(at) {
        const date = new Date(at);
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const day = date.toDateString() === now.toDateString()
            ? '今天'
            : (new Date(now.getTime() + 86400000).toDateString() === date.toDateString()
                ? '明天'
                : `${date.getMonth() + 1}月${date.getDate()}日`);
        return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    async sendReminderList(session) {
        const userId = String(session.userId || '');
        const items = [...this._reminders.values()]
            .filter((item) => item.userId === userId)
            .sort((a, b) => a.at - b.at);
        if (!items.length) {
            await this.sendReply(session, '你还没有定时提醒');
            return;
        }
        const lines = items.slice(0, 10).map((item, index) => `${index + 1}. [${item.id}] ${this.formatReminderTime(item.at)} ${item.text}`);
        await this.sendReply(session, lines.join('\n'));
    }
    async cancelReminder(session, id) {
        const key = String(id || '').trim();
        const reminder = this._reminders.get(key);
        if (!reminder || reminder.userId !== String(session.userId || '')) {
            await this.sendReply(session, '没找到这条提醒');
            return;
        }
        this._reminders.delete(key);
        this.clearReminderTimer(key);
        this.saveReminders();
        await this.sendReply(session, `已取消：${reminder.text}`);
    }
    async handleReminderCommand(session, rest) {
        const cmd = String(rest || '').trim();
        if (!cmd)
            return false;
        if (/^(提醒|定时)列表$/.test(cmd)) {
            await this.sendReminderList(session);
            return true;
        }
        const cancel = cmd.match(/^(?:取消提醒|取消定时)\s+(\S+)$/);
        if (cancel) {
            await this.cancelReminder(session, cancel[1]);
            return true;
        }
        if (!/^(提醒|定时)\s+/.test(cmd))
            return false;
        const parsed = parseReminderText(cmd, Date.now());
        if (!parsed)
            return false;
        const reminder = {
            id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
            groupId: String(session.guildId || session.channelId || ''),
            userId: String(session.userId || ''),
            at: parsed.at,
            text: parsed.content,
            createdAt: Date.now(),
        };
        this.addReminder(reminder);
        const confirmation = `好，${this.formatReminderTime(parsed.at)} 提醒你：${parsed.content}`;
        await this.sendReply(session, confirmation);
        try {
            this.ai.recordSelf(session, confirmation);
        }
        catch { /* ignore */ }
        return true;
    }
    async handleReminderRequest(session) {
        if (!session.guildId)
            return false;
        const text = this.extractTextForFilter(session);
        if (!/(提醒|定时|叫我)/.test(text))
            return false;
        const selfId = String(session.bot?.selfId || '');
        const rawContent = String(session.content || '');
        const atBot = !!selfId && new RegExp(`<at\\b[^>]*(?:id|qq)=["']?${selfId}`).test(rawContent);
        if (!atBot && !/^\s*(?:提醒|定时|叫我)/.test(text) && !/^\s*\[bot\]/i.test(rawContent))
            return false;
        const parsed = parseReminderText(text, Date.now());
        if (!parsed)
            return false;
        const reminder = {
            id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
            groupId: String(session.guildId),
            userId: String(session.userId || ''),
            at: parsed.at,
            text: parsed.content,
            createdAt: Date.now(),
        };
        this.addReminder(reminder);
        const confirmation = `好，${this.formatReminderTime(parsed.at)} 提醒你：${parsed.content}`;
        await this.sendReply(session, confirmation);
        try {
            this.ai.recordSelf(session, confirmation);
        }
        catch { /* ignore */ }
        return true;
    }
    touchIdleTopic(session) {
        const groupId = String(session?.guildId || '');
        const minutes = Number(this.config?.aiIdleTopicMinutes ?? 0);
        if (!groupId || !minutes)
            return;
        try {
            if (!this.ai.resolveEnabled(session))
                return;
        }
        catch { /* ignore */ }
        const old = this._idleTimers.get(groupId);
        if (old)
            clearTimeout(old);
        const timer = setTimeout(() => {
            this.fireIdleTopic(groupId).catch((error) => this._logger.warn(`[idle] ${String(error)}`));
        }, minutes * 60000);
        timer.unref?.();
        this._idleTimers.set(groupId, timer);
    }
    async fireIdleTopic(groupId) {
        this._idleTimers.delete(groupId);
        const hour = new Date().getHours();
        const min = Number(this.config?.aiIdleTopicMinHour ?? 9);
        const max = Number(this.config?.aiIdleTopicMaxHour ?? 23);
        if (hour < min || hour >= max)
            return;
        const cooldown = Math.max(1, Number(this.config?.aiIdleTopicCooldownMinutes ?? 60)) * 60000;
        if (Date.now() - (this._lastIdleTopicAt.get(groupId) || 0) < cooldown)
            return;
        const text = await this.ai.idleTopic(groupId);
        if (!text)
            return;
        await this.sendGroupText(groupId, text);
        try {
            this.ai.recordSelfText(groupId, text);
        }
        catch { /* ignore */ }
        this._lastIdleTopicAt.set(groupId, Date.now());
        this._logger.info(`[idle] topic sent group=${groupId} chars=${text.length}`);
    }
    async sendGroupText(groupId, text) {
        const bots = this.ctx?.bots || [];
        const bot = bots.find((b) => b.platform === 'onebot' && b.status !== 'offline')
            || bots.find((b) => b.platform === 'onebot')
            || bots[0];
        if (!bot)
            return;
        await bot.sendMessage(groupId, koishi_1.h.text(text), groupId);
    }
    disposeSchedulers() {
        for (const timer of this._reminderTimers.values())
            clearTimeout(timer);
        for (const timer of this._idleTimers.values())
            clearTimeout(timer);
        this._reminderTimers.clear();
        this._idleTimers.clear();
        try {
            if (this.ai && typeof this.ai.dispose === 'function')
                this.ai.dispose();
        }
        catch (error) {
            this._logger.warn(`[dispose] AI 引擎清理失败: ${String(error)}`);
        }
    }
    isPlatformAllowed(platform) {
        if (!platform)
            return false;
        const list = Array.isArray(this.config && this.config.platformFilter)
            ? this.config.platformFilter
            : ['onebot'];
        return list.includes(platform);
    }
    sessionTag(session) {
        if (!session)
            return 'platform=unknown user=unknown guild=unknown';
        return `platform=${session.platform ?? 'unknown'} user=${session.userId ?? 'unknown'} guild=${session.guildId ?? 'private'}`;
    }
    styleText(text) {
        // 旧的「Meow 风格」已移除：想要喵味请在 qqgm-chat-style 里加一个风格 skill。
        return text;
    }
    getMessageText(session) {
        const raw = session?.content ?? '';
        return raw
            .replace(/\[CQ:[^\]]+\]/g, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }
    aiGroupKey(session) {
        if (!session?.guildId)
            return '';
        return `${session.platform ?? 'unknown'}:${session.guildId}`;
    }
    /**
     * 统一的三态开关解析：单个群设置优先，未设置时跟随全局。
     *
     * 规则（这是本插件的核心约定）：
     *   1) 单个群**显式设置**了该值 → 无条件以它为准，**不受全局开关影响**
     *      （所以全局关着，某个群单独打开也能生效）
     *   2) 单个群**未设置**（undefined）→ 跟随全局
     *
     * 注意：用 `!== undefined` 判断，这样 `false` 也算"已设置"，
     * 不会被 `??` 或 `||` 误判为"未设置"。
     */
    resolveSwitch(rule, ruleKey, globalKey) {
        if (rule && rule[ruleKey] !== undefined)
            return rule[ruleKey];
        return this.config[globalKey];
    }
    extractAiMessageText(session) {
        const text = this.getMessageText(session)
            .replace(/\s+/g, ' ')
            .trim();
        return text;
    }
    // ============ 黑名单（按群独立存储：banMember_<群号>.md） ============
    /**
     * 解析本群黑名单文件路径。
     * 文件名由模板推导：banMember.md -> banMember_<群号>.md
     * 这样每个群一份独立文件，可在 Explorer 中分别查看/编辑。
     */
    getBlacklistFilePath(session) {
        const base = (this.ctx && this.ctx.baseDir) || process.cwd();
        const groupId = this.normalizeGuildId(session && session.guildId) || 'unknown';
        const tpl = (this.config.blacklistFileName || 'banMember.md').trim();
        const dot = tpl.lastIndexOf('.');
        const baseName = dot > 0 ? tpl.slice(0, dot) : tpl;
        const ext = dot > 0 ? tpl.slice(dot) : '';
        return node_path_1.default.resolve(base, `${baseName}_${groupId}${ext}`);
    }
    async readBlacklistFile(session) {
        try {
            return await node_fs_1.default.promises.readFile(this.getBlacklistFilePath(session), 'utf8');
        }
        catch {
            return '';
        }
    }
    async writeBlacklistFile(session, content) {
        await node_fs_1.default.promises.writeFile(this.getBlacklistFilePath(session), String(content), 'utf8');
    }
    /** 解析 banMember.md -> [{qq, name, at}]，按 QQ 去重 */
    parseBlacklist(content) {
        const out = [];
        const seen = new Set();
        const lines = String(content || '').split(/\r?\n/);
        let cur = null;
        const flush = () => {
            if (cur && cur.qq && !seen.has(cur.qq)) {
                seen.add(cur.qq);
                out.push(cur);
            }
            cur = null;
        };
        for (const line of lines) {
            const m = line.match(/^##\s*(\d{5,12})\s*(?:·\s*(.*))?\s*$/);
            if (m) {
                flush();
                cur = { qq: m[1], name: (m[2] || '').trim(), at: '' };
                continue;
            }
            if (!cur)
                continue;
            const t = line.match(/^-\s*加入时间\s*[:：]\s*(.*)$/);
            if (t)
                cur.at = t[1].trim();
        }
        flush();
        return out;
    }
    /** 序列化（保持人类可读，便于在 Explorer 里直接改） */
    serializeBlacklist(entries, groupId) {
        const lines = [
            `# 黑名单成员（群 ${groupId || '未知'}）`,
            '',
            '> 每个条目以 `---` 分隔。格式：`## QQ号 · 备注`，`- 加入时间:` 记录时间。',
            '> 本文件仅对应该群，可直接用控制台左侧「探索器 Explorer」编辑。',
            '',
        ];
        for (const e of entries) {
            lines.push('---', '', `## ${e.qq}${e.name ? ' · ' + e.name : ''}`, `- 加入时间: ${e.at || ''}`, '');
        }
        return lines.join('\n');
    }
    blacklistScope(session) {
        return { kind: 'group', id: this.normalizeGuildId(session && session.guildId) || 'unknown' };
    }
    async getBlacklist(session) {
        const db = this.getQqgmDb();
        if (db && db.listBlacklist)
            return db.listBlacklist(this.blacklistScope(session));
        return this.parseBlacklist(await this.readBlacklistFile(session));
    }
    async isBlacklisted(session, qq) {
        const id = String(qq ?? '').trim();
        if (!id)
            return false;
        const db = this.getQqgmDb();
        if (db && db.isBlacklisted)
            return db.isBlacklisted(this.blacklistScope(session), id);
        return (await this.getBlacklist(session)).some((e) => e.qq === id);
    }
    /** 加入本群黑名单。返回 { ok, message } */
    async addToBlacklist(session, qq, name) {
        const id = String(qq ?? '').trim();
        if (!/^\d{5,12}$/.test(id))
            return { ok: false, message: 'QQ 号格式不正确。' };
        const db = this.getQqgmDb();
        if (db && db.addBlacklist) {
            const ok = db.addBlacklist(this.blacklistScope(session), { qq: id, name: String(name ?? '').trim() });
            return ok
                ? { ok: true, message: `已将 ${id} 加入黑名单` }
                : { ok: false, message: '该成员已在黑名单中。' };
        }
        const list = await this.getBlacklist(session);
        if (list.some((e) => e.qq === id))
            return { ok: false, message: '该成员已在黑名单中。' };
        const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
        list.push({ qq: id, name: String(name ?? '').trim(), at: stamp });
        await this.writeBlacklistFile(session, this.serializeBlacklist(list, this.normalizeGuildId(session && session.guildId)));
        return { ok: true, message: `已将 ${id} 加入黑名单` };
    }
    /** 从本群黑名单移除。返回 { ok, message } */
    async removeFromBlacklist(session, qq) {
        const id = String(qq ?? '').trim();
        const db = this.getQqgmDb();
        if (db && db.removeBlacklist) {
            const ok = db.removeBlacklist(this.blacklistScope(session), id);
            return ok
                ? { ok: true, message: `已将 ${id} 移出黑名单` }
                : { ok: false, message: `删除失败，未找到人员 ${id}` };
        }
        const list = await this.getBlacklist(session);
        const next = list.filter((e) => e.qq !== id);
        if (next.length === list.length)
            return { ok: false, message: `删除失败，未找到人员 ${id}` };
        await this.writeBlacklistFile(session, this.serializeBlacklist(next, this.normalizeGuildId(session && session.guildId)));
        return { ok: true, message: `已将 ${id} 移出黑名单` };
    }
    /** 该群是否启用黑名单（单群设置优先，未设置跟随全局） */
    resolveBlacklistEnabled(session) {
        const currentGuild = this.normalizeGuildId(session && session.guildId);
        const rule = findGroupRule(this.config.groupRules, currentGuild, (value) => this.normalizeGuildId(value));
        return this.resolveSwitch(rule, 'blacklistEnabled', 'enableBlacklist');
    }
    /** 取群成员信息（用于校验"必须是群内人员"并拿到昵称） */
    /**
     * 提取本条消息中 @ 到的目标 QQ 号（@ 可代替 QQ 号作为指令目标）。
     * 支持三种来源：CQ 码 [CQ:at,qq=xxx]、Koishi 的 at 元素、content 里的 <at id="xxx"/>。
     * 排除 @全体成员 与 @机器人自身。
     */
    extractMentionedTargets(session) {
        const out = [];
        const push = (v) => {
            const s = String(v == null ? '' : v).trim();
            if (!s || s === 'all' || s === '0')
                return;
            const self = String(session?.bot?.selfId ?? '');
            if (self && s === self)
                return;
            if (!out.includes(s))
                out.push(s);
        };
        const content = session?.content || '';
        // CQ 码
        for (const chunk of content.match(/\[CQ:at,[^\]]*\]/gi) || []) {
            const m = chunk.match(/(?:qq|id)=([^,\]]+)/i);
            if (m)
                push(decodeURIComponent(m[1]));
        }
        // Koishi at 元素
        for (const el of session?.elements || []) {
            if (String(el?.type || '').toLowerCase() !== 'at')
                continue;
            push(el.attrs?.qq ?? el.attrs?.id ?? el.qq ?? el.id);
        }
        // HTML 形式
        for (const tag of content.match(/<at\b[^>]*\/?>/gi) || []) {
            const m = tag.match(/(?:id|qq)\s*=\s*"([^"]*)"/i) || tag.match(/(?:id|qq)\s*=\s*'([^']*)'/i);
            if (m)
                push(m[1]);
        }
        return out;
    }
    async fetchGroupMember(session, qq) {
        const onebot = this.getOneBotApi(session);
        const groupId = this.toGroupId(session);
        const uid = Number(qq);
        if (!onebot?.getGroupMemberInfo || groupId == null || !Number.isFinite(uid))
            return null;
        try {
            const info = await onebot.getGroupMemberInfo(groupId, uid, true);
            if (!info)
                return null;
            return {
                qq: String(uid),
                name: String(info.card || info.nickname || info.nick || '').trim(),
            };
        }
        catch {
            return null;
        }
    }
    // ============ 记忆库 ============
    /**
     * 记忆按作用域分文件：
     *   群聊 → Memory_<群号>_群聊.md
     *   私聊 → Memory_<QQ号>_私聊.md
     *
     * scope 为空时回落到旧的单文件（memoryFileName），保持兼容。
     * @param {{kind:'group'|'private', id:string}|null} scope
     */
    getMemoryFilePath(scope) {
        const base = (this.ctx && this.ctx.baseDir) || process.cwd();
        const legacy = (this.config.memoryFileName || 'Memory.md').trim();
        const kind = scope && scope.kind;
        const id = scope && String(scope.id || '').replace(/[^\w.-]/g, '');
        if (!kind || !id) {
            return node_path_1.default.resolve(base, legacy);
        }
        if (this.config.memoryPerScope === false) {
            return node_path_1.default.resolve(base, legacy);
        }
        const label = kind === 'private' ? '私聊' : '群聊';
        // 从旧文件名里取基础名，例如 Memory.md → Memory
        const stem = legacy.replace(/\.md$/i, '') || 'Memory';
        return node_path_1.default.resolve(base, `${stem}_${id}_${label}.md`);
    }
    /** 把 session 归一成作用域；群聊取群号，私聊取对方 QQ 号。 */
    memoryScopeOf(session) {
        if (!session) return null;
        const isDirect = session.isDirect === true || !session.guildId;
        if (isDirect) {
            const uid = String(session.userId || '').trim();
            return uid ? { kind: 'private', id: uid } : null;
        }
        const gid = String(session.guildId || '').trim();
        return gid ? { kind: 'group', id: gid } : null;
    }
    /** 启动完成后主动探测一次统一库，并把词库同步进去。 */
    initDatabase() {
        const db = this.getQqgmDb();
        if (db) {
            this._logger.info('[db] 已连接 qqgm-sqlite 统一数据库');
            const missing = [];
            if (typeof db.memory?.supersedeSimilar !== 'function') missing.push('memory.supersedeSimilar');
            if (typeof db.memory?.listReflections !== 'function') missing.push('memory.listReflections');
            if (typeof db.memory?.rejectReflection !== 'function') missing.push('memory.rejectReflection');
            if (typeof db.memory?.restoreReflection !== 'function') missing.push('memory.restoreReflection');
            if (typeof db.agent?.recordMessage !== 'function') missing.push('agent.recordMessage');
            if (missing.length) {
                this._logger.warn(
                    `[db] 检测到 qqgm-sqlite 版本过旧，缺少 Agent v2.0 必需接口 (${missing.join(', ')})，`
                    + '反思记忆撤销/恢复与混合记忆更新将降级；请升级 @nestim/koishi-plugin-qqgm-sqlite >= 1.2.0',
                );
            }
        }
    }
    /** 运行时探测 qqgm-sqlite；只有 databaseBackend=qqgm-sqlite 且服务存在时才返回。 */
    getQqgmDb() {
        if (String(this.config.databaseBackend || 'builtin') !== 'qqgm-sqlite')
            return null;
        let db = null;
        try {
            db = this.ctx.root.get('qqgmDb') || this.ctx.get('qqgmDb') || null;
        }
        catch {
            db = null;
        }
        if (!db) {
            if (!this._dbBackendWarned) {
                this._dbBackendWarned = true;
                this._logger.warn('[db] databaseBackend=qqgm-sqlite，但未检测到 qqgm-sqlite 服务，已回退内置存储');
            }
            return null;
        }
        if (!this._dbWordsSynced) {
            try {
                db.syncWordRules(this.config);
                this._dbWordsSynced = true;
            }
            catch (error) {
                this._logger.warn(`[db] 词库同步到 qqgm-sqlite 失败：${String(error)}`);
            }
        }
        return db;
    }
    /** 按配置懒加载记忆库；统一库优先，其次 SQLite，最后 MD。 */
    getMemoryStore() {
        const db = this.getQqgmDb();
        if (db && db.memory) {
            if (this._memoryStore !== db.memory) {
                this._memoryStore = db.memory;
                this._logger.info('[memory] 使用 qqgm-sqlite 统一数据库');
            }
            return this._memoryStore;
        }
        if (String(this.config.memoryBackend || 'md') !== 'sqlite')
            return null;
        if (this._memoryStore)
            return this._memoryStore;
        try {
            const base = (this.ctx && this.ctx.baseDir) || process.cwd();
            const file = node_path_1.default.resolve(base, String(this.config.memoryDbFile || 'data/qqgm-memory.sqlite'));
            this._memoryStore = new SqliteMemoryStore(file);
            this._logger.info(`[memory] SQLite 后端已启用: ${file}`);
            return this._memoryStore;
        }
        catch (error) {
            this._logger.warn(`[memory] SQLite 初始化失败，回退 MD: ${String(error)}`);
            return null;
        }
    }
    async readMemoryFile(scope) {
        const store = this.getMemoryStore();
        if (store) {
            try {
                return store.render(scope);
            }
            catch (error) {
                this._logger.warn(`[memory] SQLite 读取失败: ${String(error)}`);
                return '';
            }
        }
        const p = this.getMemoryFilePath(scope);
        try {
            return await node_fs_1.default.promises.readFile(p, 'utf8');
        }
        catch {
            return '';
        }
    }
    async writeMemoryFile(content, scope) {
        const store = this.getMemoryStore();
        if (store) {
            store.replaceFromMarkdown(scope, content);
            return;
        }
        const p = this.getMemoryFilePath(scope);
        await node_fs_1.default.promises.writeFile(p, String(content), 'utf8');
    }
    extractMemoryBlocks(content) {
        return String(content)
            .split(/\r?\n---\r?\n/)
            .map((b) => b.trim())
            .filter(Boolean);
    }
    /**
     * 记忆库写互斥：把「读整档 → 改 → 整写」串行化。
     * 并发保存时后一次读到的才是前一次写完的内容，不会互相覆盖丢条目。
     * 记忆属于低频写，一把 promise 队列足够，无需文件锁。
     */
    runMemoryWriteLocked(task) {
        const run = this._memoryWriteLock.then(() => task());
        // 锁链本身永不 reject，失败只回传给调用方，避免一次失败卡死后续写入
        this._memoryWriteLock = run.then(() => undefined, () => undefined);
        return run;
    }
    /**
     * 追加一条记忆。
     * @param {string} userId 写入者（旧字段，保留用于标记）
     * @param {string} content 记忆正文
     * @param {{kind:'group'|'private', id:string}|null} scope 作用域；为空则写旧单文件
     * @param {string} [label] 自定义来源标记，例如「自动归纳」
     */
    async saveMemoryToFile(userId, content, scope, label) {
        return this.runMemoryWriteLocked(async () => {
            const now = new Date();
            const stamp = now.toLocaleString('zh-CN', { hour12: false });
            const who = label || `用户 ${userId || 'unknown'}`;
            const block = `## ${stamp} · ${who}\n${String(content).trim()}`;
            const store = this.getMemoryStore();
            if (store) {
                return store.add(scope, {
                    content: String(content).trim(),
                    label: who,
                });
            }
            const existing = (await this.readMemoryFile(scope)).trim();
            const next = existing ? `${existing}\n\n---\n\n${block}\n` : `${block}\n`;
            await this.writeMemoryFile(next, scope);
            return block;
        });
    }
    /**
     * 自动归纳专用写入：追加一条新记忆，并可同时删掉若干旧条目。
     * 用于「每 N 条压缩成 1 条」——remove 里的旧条目会被新条目替换。
     */
    async commitAutoMemory(scope, payload) {
        const add = String(payload && payload.add || '').trim();
        if (!add)
            return null;
        const remove = new Set((payload && payload.remove || [])
            .map((item) => String(item || '').trim())
            .filter(Boolean));
        const label = String(payload && payload.label || '自动归纳');
        const category = String(payload && payload.category || '').trim();
        const topicId = String(payload && payload.topicId || category || '').trim();
        const sourceSeqs = String(payload && payload.sourceSeqs || '').trim();
        const fullLabel = category ? `${label} · ${category}` : label;
        return this.runMemoryWriteLocked(async () => {
            const now = new Date();
            const stamp = now.toLocaleString('zh-CN', { hour12: false });
            const block = `## ${stamp} · ${fullLabel}\n${add}`;
            const store = this.getMemoryStore();
            if (store) {
                if (typeof store.supersedeSimilar === 'function' && !remove.size) {
                    try {
                        store.supersedeSimilar(scope, add, { category });
                    }
                    catch { /* ignore */ }
                }
                const written = store.commit(scope, {
                    add,
                    remove: [...remove],
                    label,
                    category,
                    topicId,
                    sourceSeqs,
                });
                const removedCount = typeof store.lastCommitRemoved === 'number'
                    ? store.lastCommitRemoved
                    : remove.size;
                try {
                    this.events?.emit?.('memory.committed', {
                        scopeKind: scope && scope.kind,
                        scopeId: scope && scope.id,
                        category: category || '其他',
                        chars: add.length,
                        removed: removedCount,
                        at: Date.now(),
                    });
                }
                catch { /* ignore */ }
                return written || block;
            }
            const existing = (await this.readMemoryFile(scope)).trim();
            const blocks = this.extractMemoryBlocks(existing);
            const kept = [];
            let insertAt = -1;
            for (const item of blocks) {
                if (remove.has(item)) {
                    if (insertAt < 0)
                        insertAt = kept.length;
                    continue;
                }
                kept.push(item);
            }
            const actualRemoved = blocks.length - kept.length;
            if (insertAt < 0)
                insertAt = kept.length;
            kept.splice(insertAt, 0, block);
            const next = kept.length ? `${kept.join('\n\n---\n\n')}\n` : `${block}\n`;
            await this.writeMemoryFile(next, scope);
            try {
                this.events?.emit?.('memory.committed', {
                    scopeKind: scope && scope.kind,
                    scopeId: scope && scope.id,
                    category: category || '其他',
                    chars: add.length,
                    removed: actualRemoved,
                    at: Date.now(),
                });
            }
            catch { /* ignore */ }
            return block;
        });
    }
    async searchMemory(keyword, limit = 8, scope) {
        const store = this.getMemoryStore();
        if (store) {
            try {
                return store.search(scope, keyword, limit);
            }
            catch (error) {
                this._logger.warn(`[memory] SQLite 搜索失败: ${String(error)}`);
                return [];
            }
        }
        const blocks = this.extractMemoryBlocks(await this.readMemoryFile(scope));
        const kw = String(keyword || '').trim();
        if (!kw)
            return blocks.slice(-limit);
        return blocks.filter((b) => b.includes(kw)).slice(-limit);
    }
    /** 按关键词删除记忆条目（含该关键词的整条记忆块）。返回 { ok, removed, message } */
    async deleteMemoryByKeyword(keyword, scope) {
        const kw = String(keyword ?? '').trim();
        if (!kw)
            return { ok: false, removed: 0, message: '关键词为空。' };
        const store = this.getMemoryStore();
        if (store) {
            const removed = store.deleteByKeyword(scope, kw);
            return removed
                ? { ok: true, removed, message: `已删除 ${removed} 条` }
                : { ok: false, removed: 0, message: `未找到包含「${kw}」的记忆` };
        }
        // 同样走写锁：删除与保存并发时不会互相覆盖
        return this.runMemoryWriteLocked(async () => {
            const blocks = this.extractMemoryBlocks(await this.readMemoryFile(scope));
            if (!blocks.length)
                return { ok: false, removed: 0, message: '记忆库为空。' };
            const kept = blocks.filter((b) => !b.includes(kw));
            const removed = blocks.length - kept.length;
            if (!removed)
                return { ok: false, removed: 0, message: `未找到包含「${kw}」的记忆` };
            const content = kept.length ? kept.join('\n\n---\n\n') + '\n' : '';
            await this.writeMemoryFile(content, scope);
            return { ok: true, removed, message: `已删除 ${removed} 条` };
        });
    }
    getDisplayName(session) {
        // 群名片优先（author.nick = sender.card），其次 QQ 昵称，最后 QQ 号；
        // author.nickname 在 onebot 适配器里恒为 undefined，不再作为一级。
        return session.author?.nick?.trim()
            || session.author?.name?.trim()
            || session.username?.trim()
            || session.userId
            || 'unknown';
    }
    splitAiReplyParts(text) {
        const source = text.trim();
        if (!source)
            return [];
        const chunks = source
            .split(/\n+/g)
            .flatMap((line) => line.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [line])
            .map((item) => item.trim().replace(/[。；;]+$/g, '').trim())
            .filter(Boolean);
        if (!chunks.length)
            return [source];
        const maxParts = 4;
        if (chunks.length <= maxParts)
            return chunks;
        return [
            ...chunks.slice(0, maxParts - 1),
            chunks.slice(maxParts - 1).join(' '),
        ];
    }
    async waitHumanLikeDelay(minMs = 420, maxMs = 1100) {
        const lower = Math.max(0, minMs);
        const upper = Math.max(lower, maxMs);
        const delay = Math.floor(Math.random() * (upper - lower + 1)) + lower;
        await new Promise((resolve) => setTimeout(resolve, delay));
    }
    extractImageUrls(session) {
        if (!this.config.aiEnableImageRecognition)
            return [];
        const maxCount = Math.max(0, this.config.aiImageMaxCount || 0);
        if (!maxCount)
            return [];
        return this.extractMessageImageUrls(session, maxCount);
    }
    isImageReference(value) {
        if (!value || typeof value !== 'string')
            return false;
        const v = value.trim();
        if (!v)
            return false;
        if (/^https?:\/\//i.test(v))
            return true;
        if (/^data:image\//i.test(v))
            return true;
        if (/^base64:\/\//i.test(v))
            return true;
        if (/^file:\/\//i.test(v))
            return true;
        if (/^[A-Za-z]:[\\/]/.test(v) || v.startsWith('/'))
            return true;
        // NapCat 常见：纯文件名 / hash.jpg
        if (/^[0-9A-Fa-f]{16,}\.[A-Za-z0-9]{2,5}$/.test(v))
            return true;
        return false;
    }
    extractImageCandidates(session, maxCount = 6) {
        const out = [];
        for (const item of this.extractImageElements(session)) {
            for (const candidate of [item.url, item.ref]) {
                if (!this.isImageReference(candidate))
                    continue;
                if (!out.includes(candidate))
                    out.push(candidate);
            }
        }
        return out.slice(0, Math.max(1, maxCount));
    }
    detectImageMime(buffer, fallback = 'image/jpeg') {
        if (!buffer || buffer.length < 12)
            return fallback;
        const b = buffer;
        if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF)
            return 'image/jpeg';
        if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47)
            return 'image/png';
        if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46)
            return 'image/gif';
        if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
            && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)
            return 'image/webp';
        if (b[0] === 0x42 && b[1] === 0x4D)
            return 'image/bmp';
        return fallback;
    }
    /**
     * 把原始图片字节包成 data URL；BMP 会先转成 PNG。
     * 视觉模型（DeepSeek 等）只认 webp/png/jpeg/gif，BMP 会被 400 拒掉。
     */
    buildImageDataUrl(buffer) {
        if (!buffer || !buffer.length)
            return '';
        if (bmp_1.isBmp(buffer)) {
            const png = bmp_1.bmpToPng(buffer);
            if (png && png.length) {
                this._logger?.info?.(`[vision] BMP 已转为 PNG（${buffer.length} → ${png.length} 字节）`);
                return `data:image/png;base64,${png.toString("base64")}`;
            }
            this._logger?.warn?.('[vision] BMP 转 PNG 失败，跳过这张图');
            return '';
        }
        return `data:${this.detectImageMime(buffer)};base64,${buffer.toString("base64")}`;
    }
    async resolveImageReferenceToDataUrl(ref, session) {
        const value = String(ref ?? '').trim();
        if (!value)
            return '';
        // 已经是 data URL，直接沿用
        if (/^data:image\//i.test(value)) {
            return value.length > 64 * 1024 * 1024 ? '' : value;
        }
        try {
            let finalUrl = value;
            let headers = {};
            if (/^base64:\/\//i.test(value)) {
                // Koishi/OneBot 常见形态：base64://<裸base64>
                const raw = value.replace(/^base64:\/\//i, '');
                const buffer = Buffer.from(raw, 'base64');
                if (!buffer.length)
                    return '';
                return this.buildImageDataUrl(buffer);
            }
            if (/^https?:\/\//i.test(value)) {
                // OneBot 的 get_image 能把 file_id 换成可访问链接
                const direct = await this.fetchImageAsDataUrl(value, headers);
                if (direct)
                    return direct;
                return '';
            }
            // 其余形态（file_id / 文件名 / 本地路径）交给 get_image 解析
            const onebot = this.getOneBotApi(session);
            if (onebot?.getImage) {
                const resolved = await onebot.getImage(value).catch(() => null);
                const url = resolved?.url || resolved?.file || resolved?.filename || '';
                const isLocal = url && !/^https?:\/\//i.test(url) && !/^data:/i.test(url);
                if (isLocal) {
                    try {
                        finalUrl = String(url).replace(/^file:\/\//i, '');
                    }
                    catch {
                        finalUrl = '';
                    }
                }
                else if (url) {
                    const dataUrl = await this.fetchImageAsDataUrl(url, headers);
                    if (dataUrl)
                        return dataUrl;
                }
                if (finalUrl && finalUrl !== value && !/^https?:\/\//i.test(finalUrl)) {
                    try {
                        const buffer = await node_fs_1.default.promises.readFile(finalUrl);
                        if (buffer.length)
                            return this.buildImageDataUrl(buffer);
                    }
                    catch {
                        return '';
                    }
                }
            }
            if (/^file:\/\//i.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/')) {
                const localPath = value.replace(/^file:\/\//i, '');
                const buffer = await node_fs_1.default.promises.readFile(localPath).catch(() => null);
                if (buffer?.length)
                    return this.buildImageDataUrl(buffer);
            }
            return '';
        }
        catch (error) {
            this._logger.warn(`[img-fetch] resolve failed: ${String(error)} ref=${value.slice(0, 120)} | ${this.sessionTag(session)}`);
            return '';
        }
    }
    async fetchImageAsDataUrl(url, extraHeaders = {}) {
        const MAX_BYTES = 8 * 1024 * 1024;
        const cached = this._imageDataUrlCache?.get(url);
        if (cached !== undefined)
            return cached;
        if (!this._imageDataUrlCache)
            this._imageDataUrlCache = new Map();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 12_000);
        try {
            const response = await fetch(url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) NapCat/QQ',
                    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                    ...extraHeaders,
                },
                redirect: 'follow',
                signal: controller.signal,
            });
            if (!response.ok) {
                this._logger.warn(`[img-fetch] http ${response.status} url=${url.slice(0, 140)}`);
                this.rememberImageDataUrl(url, '');
                return '';
            }
            const arrayBuffer = await response.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            if (!buffer.length) {
                this.rememberImageDataUrl(url, '');
                return '';
            }
            if (buffer.length > MAX_BYTES) {
                this._logger.warn(`[img-fetch] image too large (${buffer.length} bytes) url=${url.slice(0, 140)}`);
                this.rememberImageDataUrl(url, '');
                return '';
            }
            const mime = this.detectImageMime(buffer, response.headers.get('content-type')?.split(';')[0] || 'image/jpeg');
            const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
            this.rememberImageDataUrl(url, dataUrl);
            return dataUrl;
        }
        catch (error) {
            this._logger.warn(`[img-fetch] download failed: ${String(error)} url=${url.slice(0, 140)}`);
            this.rememberImageDataUrl(url, '');
            return '';
        }
        finally {
            clearTimeout(timeout);
        }
    }
    rememberImageDataUrl(url, dataUrl) {
        if (!this._imageDataUrlCache)
            this._imageDataUrlCache = new Map();
        if (this._imageDataUrlCache.size > 64)
            this._imageDataUrlCache.clear();
        this._imageDataUrlCache.set(url, dataUrl);
    }
    async resolveImagesForModel(refs, session, maxCount) {
        const limit = Math.max(1, maxCount || 1);
        const out = [];
        for (const ref of refs) {
            if (out.length >= limit)
                break;
            const candidates = Array.isArray(ref) ? ref : [ref];
            for (const candidate of candidates) {
                const dataUrl = await this.resolveImageReferenceToDataUrl(candidate, session);
                if (dataUrl) {
                    out.push(dataUrl);
                    break;
                }
            }
        }
        return out;
    }
    /**
     * 把 extractImageElements 的结构化条目解析为可直接喂给模型的 data URL。
     * 每个条目会依次尝试：原始 URL -> 本地文件名（走 OneBot get_image）。
     */
    async resolveVisualItemsForModel(items, session, maxCount) {
        const limit = Math.max(1, maxCount || 1);
        const out = [];
        for (const item of items) {
            if (out.length >= limit)
                break;
            const attempts = [];
            if (item.url)
                attempts.push(item.url);
            if (item.ref && item.ref !== item.url)
                attempts.push(item.ref);
            for (const candidate of attempts) {
                const dataUrl = await this.resolveImageReferenceToDataUrl(candidate, session);
                if (dataUrl) {
                    out.push(dataUrl);
                    break;
                }
            }
        }
        return out;
    }
    isImageSendableUrl(value) {
        if (!value || typeof value !== 'string')
            return false;
        const v = value.trim();
        if (/^https?:\/\//i.test(v))
            return true;
        if (/^data:image\//i.test(v))
            return true;
        return false;
    }
    decodeHtmlEntities(value) {
        if (typeof value !== 'string' || !value)
            return '';
        return value
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#0?39;/g, "'")
            .replace(/&apos;/gi, "'")
            .replace(/&#x2f;/gi, '/')
            .replace(/&#0?38;/g, '&');
    }
    parseHtmlTagParams(tag) {
        const params = {};
        const re = /([a-zA-Z][\w-]*)\s*=\s*"([^"]*)"|([a-zA-Z][\w-]*)\s*=\s*'([^']*)'/g;
        let m;
        while ((m = re.exec(tag))) {
            const key = (m[1] || m[3] || '').toLowerCase();
            const raw = m[2] !== undefined ? m[2] : m[4];
            if (!key)
                continue;
            params[key.replace(/-/g, '')] = this.decodeHtmlEntities(raw);
        }
        return params;
    }
    extractImageElements(session) {
        const items = [];
        const seen = new Set();
        const push = (url, ref, sticker) => {
            const u = this.decodeHtmlEntities(url || '').trim();
            const r = (ref || '').trim();
            const key = u || r;
            if (!key || seen.has(key))
                return;
            seen.add(key);
            items.push({
                url: u,
                ref: r,
                sticker: !!sticker,
                sendable: this.isImageSendableUrl(u),
            });
        };
        const isStickerParams = (params) => {
            const sub = String(params.subtype ?? params.subType ?? params['sub-type'] ?? '');
            const summary = String(params.summary ?? '');
            return sub === '1' || /动画表情|表情|贴纸|sticker|mface/i.test(summary);
        };
        // 1) CQ 码形态
        const content = session?.content ?? '';
        for (const chunk of content.match(/\[CQ:image,[^\]]*\]/gi) ?? []) {
            const params = this.parseCqImageParams(chunk);
            push(params.url || params.src || params.file, params.file_id || params.file || params.id, isStickerParams(params));
        }
        // 2) koishi onebot 适配器的 HTML 形态：<img src="..." summary="[动画表情]" .../>
        for (const tag of content.match(/<img\b[^>]*\/?>/gi) ?? []) {
            const attrs = this.parseHtmlTagParams(tag);
            push(attrs.src || attrs.url || attrs.file, attrs.file || attrs.fileid, isStickerParams(attrs));
        }
        // 3) 元素形态：type 可能是 image / img / face / sticker / mface
        for (const element of session?.elements ?? []) {
            const type = String(element?.type ?? '').toLowerCase();
            const attrs = element?.attrs ?? {};
            const rawAttrs = {};
            for (const k of Object.keys(attrs)) rawAttrs[String(k).toLowerCase().replace(/-/g, '')] = attrs[k];
            const isImgLike = type === 'img' || type === 'image';
            const isStickerLike = type === 'face' || type === 'sticker' || type === 'mface';
            if (!isImgLike && !isStickerLike)
                continue;
            const url = element?.url || element?.src
                || attrs.url || attrs.src
                || attrs.image || attrs.href || '';
            const ref = element?.file || element?.fileId || element?.file_id || element?.id
                || attrs.file || attrs.fileid || attrs.file_id || attrs.id || '';
            const sticker = isStickerLike || isStickerParams(rawAttrs) || isStickerParams(attrs);
            push(url, ref, sticker);
        }
        return items;
    }
    extractImageUrlsFromSession(session, maxCount = 4) {
        return this.extractImageElements(session)
            .filter((item) => item.sendable)
            .map((item) => item.url)
            .slice(0, Math.max(1, maxCount));
    }
    hasAnyImageElement(session) {
        if (!session)
            return false;
        if (this.extractImageElements(session).length)
            return true;
        const content = session.content ?? '';
        return /\[CQ:image,/i.test(content)
            || /<img\b/i.test(content)
            || (session.elements ?? []).some((el) => {
                const t = String(el?.type ?? '').toLowerCase();
                return t === 'img' || t === 'image' || t === 'face' || t === 'sticker' || t === 'mface';
            });
    }
    hasStickerContent(session) {
        if (!session)
            return false;
        if (/\[CQ:(face|mface|sticker),/i.test(session.content ?? ''))
            return true;
        return this.extractImageElements(session).some((item) => item.sticker);
    }
    extractMessageImageUrls(session, maxCount = 4) {
        return this.extractImageUrlsFromSession(session, maxCount);
    }
    extractImageFingerprintKeys(session, maxCount = 6) {
        const keys = [];
        const content = session.content ?? '';
        const pushKey = (value) => {
            const key = value.trim();
            if (!key)
                return;
            keys.push(key);
        };
        const hashPattern = /([A-Fa-f0-9]{32})/g;
        let hashMatch;
        while ((hashMatch = hashPattern.exec(content))) {
            pushKey(`hash:${hashMatch[1].toUpperCase()}`);
            if (keys.length >= maxCount)
                return [...new Set(keys)];
        }
        const cqPattern = /\[CQ:image,[^\]]*\]/gi;
        const cqList = content.match(cqPattern) ?? [];
        for (const chunk of cqList) {
            const file = chunk.match(/file=([^,\]]+)/i)?.[1];
            const id = chunk.match(/(?:file_id|id)=([^,\]]+)/i)?.[1];
            const md5 = chunk.match(/md5=([^,\]]+)/i)?.[1];
            const url = chunk.match(/(?:url|src)=([^,\]]+)/i)?.[1];
            let key = '';
            if (md5)
                key = `md5:${decodeURIComponent(md5).toUpperCase()}`;
            else if (file)
                key = `file:${decodeURIComponent(file)}`;
            else if (id)
                key = `id:${decodeURIComponent(id)}`;
            else if (url) {
                const u = decodeURIComponent(url);
                const hash = u.match(/([A-Fa-f0-9]{32})/)?.[1];
                if (hash)
                    key = `hash:${hash.toUpperCase()}`;
                else {
                    try {
                        const parsed = new URL(u);
                        key = `urlp:${parsed.origin}${parsed.pathname}`;
                    }
                    catch {
                        key = `url:${u.split('?')[0]}`;
                    }
                }
            }
            if (!key && file) {
                const hash = decodeURIComponent(file).match(/([A-Fa-f0-9]{32})/)?.[1];
                if (hash)
                    key = `hash:${hash.toUpperCase()}`;
            }
            if (!key)
                continue;
            pushKey(key);
            if (keys.length >= maxCount)
                return [...new Set(keys)];
        }
        const htmlImgPattern = /<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi;
        let htmlMatch;
        while ((htmlMatch = htmlImgPattern.exec(content))) {
            const src = htmlMatch[1] || '';
            const hash = src.match(/([A-Fa-f0-9]{32})/)?.[1];
            if (hash) {
                pushKey(`hash:${hash.toUpperCase()}`);
            }
            else if (src) {
                try {
                    const parsed = new URL(src);
                    pushKey(`urlp:${parsed.origin}${parsed.pathname}`);
                }
                catch {
                    pushKey(`url:${src.split('?')[0]}`);
                }
            }
            if (keys.length >= maxCount)
                return [...new Set(keys)];
        }
        const elements = session.elements ?? [];
        for (const element of elements) {
            if (element.type !== 'image')
                continue;
            const file = (typeof element.file === 'string' && element.file)
                || (typeof element.attrs?.file === 'string' && element.attrs.file);
            const id = (typeof element.id === 'string' && element.id)
                || (typeof element.attrs?.id === 'string' && element.attrs.id)
                || (typeof element.attrs?.file_id === 'string' && element.attrs.file_id);
            const md5 = typeof element.attrs?.md5 === 'string' ? element.attrs.md5 : '';
            const url = (typeof element.url === 'string' && element.url)
                || (typeof element.src === 'string' && element.src)
                || (typeof element.attrs?.url === 'string' && element.attrs.url)
                || (typeof element.attrs?.src === 'string' && element.attrs.src);
            let key = '';
            if (md5)
                key = `md5:${md5.toUpperCase()}`;
            else if (file)
                key = `file:${file}`;
            else if (id)
                key = `id:${id}`;
            else if (url) {
                const hash = url.match(/([A-Fa-f0-9]{32})/)?.[1];
                if (hash)
                    key = `hash:${hash.toUpperCase()}`;
                else {
                    try {
                        const parsed = new URL(url);
                        key = `urlp:${parsed.origin}${parsed.pathname}`;
                    }
                    catch {
                        key = `url:${url.split('?')[0]}`;
                    }
                }
            }
            if (!key && file) {
                const hash = file.match(/([A-Fa-f0-9]{32})/)?.[1];
                if (hash)
                    key = `hash:${hash.toUpperCase()}`;
            }
            if (!key)
                continue;
            pushKey(key);
            if (keys.length >= maxCount)
                break;
        }
        return [...new Set(keys)].slice(0, maxCount);
    }
    normalizeRepeatText(text) {
        return text
            .replace(/<img\b[^>]*>/gi, '[图片]')
            .replace(/\[CQ:image,[^\]]*\]/gi, '[图片]')
            .replace(/\s+/g, ' ')
            .trim();
    }
    buildRepeatPayload(session) {
        const text = this.normalizeRepeatText(this.extractAiMessageText(session));
        const images = this.extractMessageImageUrls(session, 6);
        const imageKeys = this.extractImageFingerprintKeys(session, 6);
        const normalizedText = text.replace(/\s+/g, ' ').trim();
        const textCore = normalizedText.replace(/\[图片\]/g, '').trim();
        const signature = imageKeys.length
            ? `img:${imageKeys.join('|')}|txt:${textCore}`
            : `txt:${normalizedText}`;
        const rawImageSegments = (session.content ?? '').match(/\[CQ:image,[^\]]+\]/gi) ?? [];
        const sendRefs = this.extractImageSendRefs(session);
        return { signature, text: normalizedText, images, imageKeys, rawImageSegments, sendRefs };
    }
    parseCqImageParams(chunk) {
        const body = chunk.replace(/^\[CQ:image,?/i, '').replace(/\]$/i, '');
        const params = {};
        for (const part of body.split(',')) {
            const idx = part.indexOf('=');
            if (idx <= 0)
                continue;
            const key = part.slice(0, idx).trim().toLowerCase();
            const value = part.slice(idx + 1).trim();
            if (!key || !value)
                continue;
            try {
                params[key] = decodeURIComponent(value);
            }
            catch {
                params[key] = value;
            }
        }
        return params;
    }
    extractImageRefsFromRawMessage(raw, maxCount = 6) {
        const refs = [];
        const push = (value) => {
            if (typeof value !== 'string')
                return;
            const v = value.trim();
            if (!v)
                return;
            refs.push(v);
        };
        const parseString = (text) => {
            const cqPattern = /\[CQ:image,[^\]]*\]/gi;
            for (const chunk of text.match(cqPattern) ?? []) {
                const params = this.parseCqImageParams(chunk);
                if (params.file_id)
                    push(params.file_id);
                if (params.id)
                    push(params.id);
                if (params.file)
                    push(params.file);
                if (params.url)
                    push(params.url);
                if (params.src)
                    push(params.src);
                if (refs.length >= maxCount)
                    return;
            }
            const htmlImgPattern = /<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi;
            let htmlMatch;
            while ((htmlMatch = htmlImgPattern.exec(text))) {
                push(htmlMatch[1]);
                if (refs.length >= maxCount)
                    return;
            }
        };
        const walk = (value) => {
            if (refs.length >= maxCount || value == null)
                return;
            if (typeof value === 'string') {
                parseString(value);
                return;
            }
            if (Array.isArray(value)) {
                for (const item of value) {
                    walk(item);
                    if (refs.length >= maxCount)
                        return;
                }
                return;
            }
            if (typeof value !== 'object')
                return;
            const node = value;
            const candidates = [
                node.url,
                node.src,
                node.file,
                node.id,
                node.file_id,
                node.data?.url,
                node.data?.src,
                node.data?.file,
                node.data?.id,
                node.data?.file_id,
                node.attrs?.url,
                node.attrs?.src,
                node.attrs?.file,
                node.attrs?.id,
                node.attrs?.file_id,
            ];
            for (const item of candidates) {
                push(item);
                if (refs.length >= maxCount)
                    return;
            }
            walk(node.message);
            walk(node.raw_message);
            walk(node.content);
        };
        walk(raw);
        return [...new Set(refs)].slice(0, maxCount);
    }
    extractImageSegmentsFromRawMessage(raw, maxCount = 6) {
        const segments = [];
        const push = (value) => {
            const v = value.trim();
            if (!v)
                return;
            segments.push(v);
        };
        const parseString = (text) => {
            const cqPattern = /\[CQ:image,[^\]]+\]/gi;
            for (const chunk of text.match(cqPattern) ?? []) {
                push(chunk);
                if (segments.length >= maxCount)
                    return;
            }
        };
        const walk = (value) => {
            if (segments.length >= maxCount || value == null)
                return;
            if (typeof value === 'string') {
                parseString(value);
                return;
            }
            if (Array.isArray(value)) {
                for (const item of value) {
                    walk(item);
                    if (segments.length >= maxCount)
                        return;
                }
                return;
            }
            if (typeof value !== 'object')
                return;
            const node = value;
            walk(node.message);
            walk(node.raw_message);
            walk(node.content);
        };
        walk(raw);
        return [...new Set(segments)].slice(0, maxCount);
    }
    extractImageSendRefs(session, maxCount = 6) {
        const refs = [];
        const pushRef = (value) => {
            const v = String(value ?? '').trim();
            if (!v)
                return;
            refs.push(v);
        };
        // 统一走 extractImageElements：同时覆盖 CQ 与 koishi HTML(<img>) 两种形态
        for (const item of this.extractImageElements(session)) {
            pushRef(item.ref);
            pushRef(item.url);
            if (refs.length >= maxCount)
                return [...new Set(refs)].slice(0, maxCount);
        }
        const content = session.content ?? '';
        const cqPattern = /\[CQ:image,[^\]]*\]/gi;
        for (const chunk of content.match(cqPattern) ?? []) {
            const params = this.parseCqImageParams(chunk);
            if (params.file_id)
                pushRef(params.file_id);
            if (params.id)
                pushRef(params.id);
            if (params.file)
                pushRef(params.file);
            if (params.url)
                pushRef(params.url);
            if (params.src)
                pushRef(params.src);
            if (refs.length >= maxCount)
                return [...new Set(refs)].slice(0, maxCount);
        }
        return [...new Set(refs)].slice(0, maxCount);
    }
    async fetchMessageImagePayload(session, maxCount = 6) {
        if (!this.config.repeaterEnableGetMsgRefetch)
            return { segments: [], refs: [] };
        if (session.platform !== 'onebot')
            return { segments: [], refs: [] };
        const messageId = session.messageId;
        if (!messageId)
            return { segments: [], refs: [] };
        const onebot = this.getOneBotApi(session);
        if (!onebot?.getMsg)
            return { segments: [], refs: [] };
        try {
            const data = await onebot.getMsg(messageId);
            return {
                segments: this.extractImageSegmentsFromRawMessage(data, maxCount),
                refs: this.extractImageRefsFromRawMessage(data, maxCount),
            };
        }
        catch (error) {
            this._logger.warn(`[repeater] get_msg refetch failed: ${String(error)} | ${this.sessionTag(session)} messageId=${messageId}`);
            return { segments: [], refs: [] };
        }
    }
    async sendImageRef(session, ref) {
        const value = ref.trim();
        if (!value)
            return false;
        const isHttp = /^https?:\/\//i.test(value);
        if (isHttp)
            return false;
        try {
            await session.send((0, koishi_1.h)('image', { src: value, cache: 0 }));
            return true;
        }
        catch (error) {
            this._logger.warn(`[repeater] send-image-by-file-failed: ${String(error)} | ${this.sessionTag(session)} ref=${value}`);
        }
        try {
            await session.send(koishi_1.h.image(value));
            return true;
        }
        catch {
            return false;
        }
    }
    async handleRepeater(session) {
        if (!this.config.enableRepeater)
            return;
        if (!session.guildId || !session.userId)
            return;
        if (session.userId === session.bot?.selfId)
            return;
        const groupKey = this.aiGroupKey(session);
        if (!groupKey)
            return;
        const payload = this.buildRepeatPayload(session);
        if (!payload.signature || (!payload.text && !payload.images.length && !payload.rawImageSegments.length && !payload.sendRefs.length && !payload.imageKeys.length))
            return;
        const now = Date.now();
        const prev = this.repeatStates.get(groupKey);
        const next = prev && prev.signature === payload.signature
            ? { ...prev, count: prev.count + 1, updatedAt: now }
            : { signature: payload.signature, count: 1, updatedAt: now, lastRepeatedSignature: prev?.lastRepeatedSignature, lastRepeatedAt: prev?.lastRepeatedAt };
        this.repeatStates.set(groupKey, next);
        const threshold = Math.max(2, this.config.repeaterThreshold || 3);
        if (next.count < threshold)
            return;
        const cooldownMs = Math.max(1, this.config.repeaterCooldownSeconds || 90) * 1000;
        const isSameAsLast = next.lastRepeatedSignature === payload.signature;
        if (isSameAsLast && next.lastRepeatedAt && now - next.lastRepeatedAt < cooldownMs)
            return;
        const meaningfulText = payload.text.replace(/\[图片\]/g, '').replace(/\s+/g, '').trim();
        if (meaningfulText) {
            const parts = this.splitAiReplyParts(payload.text);
            let first = true;
            for (const part of parts) {
                if (!first)
                    await this.waitHumanLikeDelay(350, 900);
                await session.send(koishi_1.h.text(part));
                first = false;
            }
        }
        let imageSent = false;
        let sendAttemptCount = 0;
        let sendSuccessCount = 0;
        let resolvedSegmentsFromGetMsg = 0;
        let resolvedRefsFromGetMsg = 0;
        const sentRefSet = new Set();
        const trySendRef = async (raw) => {
            const ref = raw.trim();
            if (!ref || /^https?:\/\//i.test(ref))
                return false;
            if (sentRefSet.has(ref))
                return false;
            sentRefSet.add(ref);
            await this.waitHumanLikeDelay(420, 980);
            sendAttemptCount += 1;
            if (await this.sendImageRef(session, ref)) {
                imageSent = true;
                sendSuccessCount += 1;
                return true;
            }
            return false;
        };
        for (const segment of payload.rawImageSegments) {
            const params = this.parseCqImageParams(segment);
            const refs = [params.file_id, params.id, params.file, params.url, params.src].filter(Boolean);
            for (const ref of refs) {
                await trySendRef(ref);
            }
        }
        if (!imageSent) {
            for (const ref of payload.sendRefs) {
                await trySendRef(ref);
            }
        }
        if (!imageSent && payload.imageKeys.length) {
            const fetched = await this.fetchMessageImagePayload(session, 6);
            resolvedSegmentsFromGetMsg = fetched.segments.length;
            resolvedRefsFromGetMsg = fetched.refs.length;
            for (const segment of fetched.segments) {
                const params = this.parseCqImageParams(segment);
                const file = params.file || '';
                const fileId = params.file_id || params.id || '';
                if (fileId)
                    await trySendRef(fileId);
                if (file && !/^https?:\/\//i.test(file))
                    await trySendRef(file);
            }
            for (const ref of fetched.refs) {
                await trySendRef(ref);
            }
        }
        const noSendableReason = !imageSent && payload.imageKeys.length ? 'no-sendable-image-payload' : '';
        const hadImages = payload.imageKeys.length > 0 || payload.sendRefs.length > 0;
        // 纯文字复读没有图片是正常的，不要误报"没有可发送的图片"
        if (!imageSent && (hadImages || !meaningfulText)) {
            this._logger.warn(`[repeater] triggered but no sendable image payload | ${this.sessionTag(session)} keys=${JSON.stringify(payload.imageKeys)} refs=${JSON.stringify(payload.sendRefs)}`);
        }
        this.repeatStates.set(groupKey, {
            ...next,
            lastRepeatedSignature: payload.signature,
            lastRepeatedAt: now,
        });
        this.logCommandResult('repeater', { ok: true, message: `repeat triggered x${next.count}` }, session, {
            text: payload.text,
            images: payload.images.length,
            imageKeys: payload.imageKeys,
            sendRefs: payload.sendRefs,
            rawSegments: payload.rawImageSegments.length,
            resolvedSegmentsFromGetMsg,
            resolvedRefsFromGetMsg,
            sendAttemptCount,
            sendSuccessCount,
            reason: noSendableReason || undefined,
        });
        this.ai.note(`群内触发复读：${payload.text || '[图片消息]'} (${payload.images.length}张图)`, groupKey);
    }
    logAuth(stage, result, session) {
        if (!this.config.logAuthCheck)
            return;
        const level = result.ok ? 'info' : 'warn';
        this._logger[level](`[auth:${stage}] ${result.message} | ${this.sessionTag(session)}`);
    }
    logCommandResult(command, result, session, extra) {
        if (!this.config.logCommandResult)
            return;
        const level = result.ok ? 'info' : 'warn';
        const plan = result.plan ? JSON.stringify(result.plan) : '-';
        const payload = extra ? ` extra=${JSON.stringify(extra)}` : '';
        this._logger[level](`[cmd:${command}] ok=${result.ok} message="${result.message}" plan=${plan}${payload} | ${this.sessionTag(session)}`);
    }
    async authorizeCommand(command, session) {
        const result = await this.authorize(session);
        this.logAuth(command, result, session);
        return result;
    }
    async authorize(session) {
        if (!session) {
            return { ok: false, message: '缺少会话上下文。', userMessage: '权限不足或上下文不符合要求。' };
        }
        const platform = session.platform;
        if (!this.isPlatformAllowed(platform)) {
            return {
                ok: false,
                message: `当前平台 ${platform ?? 'unknown'} 未启用群管理。`,
                userMessage: '当前平台未启用群管理。',
            };
        }
        const userId = session.userId;
        if (!userId) {
            return { ok: false, message: '无法识别当前账号。', userMessage: '权限不足或上下文不符合要求。' };
        }
        if (this.config.allowedUserIds.includes(userId)) {
            return { ok: true, message: '账号白名单通过。' };
        }
        if (!session.guildId) {
            return {
                ok: false,
                message: '当前账号不在白名单，且仅支持在群聊中按管理员权限使用。',
                userMessage: '仅支持群聊中按管理员权限使用。',
            };
        }
        const role = await this.resolveMemberRole(session);
        if (!role) {
            return { ok: false, message: '无法获取群成员角色，权限校验失败。', userMessage: '权限校验失败。' };
        }
        if (role === 'owner' && this.config.allowGroupOwner) {
            return { ok: true, message: '群主权限通过。' };
        }
        if (role === 'admin' && this.config.allowGroupAdmin) {
            return { ok: true, message: '群管理员权限通过。' };
        }
        return {
            ok: false,
            message: '权限不足：仅账号白名单、群主或群管理员可执行。',
            userMessage: '权限不足：仅白名单、群主或群管理员可执行。',
        };
    }
    async canUseAdminCommand(session) {
        if (!this.config.requireBotOwnerForAdmin) {
            const allowed = { ok: true, message: '已关闭 bot 群主限制，admin 子命令可用。' };
            this.logAuth('admin-visibility', allowed, session);
            return allowed;
        }
        if (!session) {
            const denied = { ok: false, message: '缺少会话上下文，admin 子命令不可用。', userMessage: '当前场景不可用该子命令。' };
            this.logAuth('admin-visibility', denied, session);
            return denied;
        }
        if (!session.guildId) {
            const denied = { ok: false, message: '当前不是群聊上下文，admin 子命令不可用。', userMessage: '请在群聊中使用该子命令。' };
            this.logAuth('admin-visibility', denied, session);
            return denied;
        }
        const botId = Number(session.bot?.selfId);
        if (!Number.isFinite(botId)) {
            const denied = { ok: false, message: `bot selfId 无法解析为数字: ${session.bot?.selfId ?? 'unknown'}`, userMessage: '当前场景不可用该子命令。' };
            this.logAuth('admin-visibility', denied, session);
            return denied;
        }
        const botRole = await this.getTargetRole(session, botId);
        // bot 只要具备群主或管理员身份，就有能力执行禁言/踢人等操作。
        // 此前要求必须是 owner，导致绝大多数群（bot 只是管理员）里群管指令全部不可用。
        if (botRole === 'owner' || botRole === 'admin') {
            const allowed = { ok: true, message: `bot(${botId}) 在当前群角色=${botRole}，具备管理能力。` };
            this.logAuth('admin-visibility', allowed, session);
            return allowed;
        }
        const denied = {
            ok: false,
            message: `bot(${botId}) 在当前群角色=${botRole ?? 'unknown'}，既不是群主也不是管理员，无法执行群管操作。`,
            userMessage: '当前群中 bot 既不是群主也不是管理员，无法执行群管操作。',
        };
        this.logAuth('admin-visibility', denied, session);
        return denied;
    }
    async isBotOwnerInGroup(session) {
        if (!session?.guildId || session.platform !== 'onebot')
            return false;
        const botId = Number(session.bot.selfId);
        if (!Number.isFinite(botId))
            return false;
        const role = await this.getTargetRole(session, botId);
        return role === 'owner';
    }
    async resolveMemberRole(session) {
        const authorRoles = session.author?.roles ?? [];
        for (const role of authorRoles) {
            const normalized = this.normalizeRole(role);
            if (normalized)
                return normalized;
        }
        const eventRole = session.event?.member?.role;
        if (eventRole === 'owner' || eventRole === 'admin' || eventRole === 'member') {
            return eventRole;
        }
        if (session.platform !== 'onebot')
            return null;
        const onebot = session.onebot;
        if (!onebot?.getGroupMemberInfo || !session.guildId || !session.userId)
            return null;
        const groupId = Number(session.guildId);
        const userId = Number(session.userId);
        if (!Number.isFinite(groupId) || !Number.isFinite(userId))
            return null;
        try {
            const info = await onebot.getGroupMemberInfo(groupId, userId, true);
            if (info.role === 'owner' || info.role === 'admin' || info.role === 'member') {
                return info.role;
            }
            return null;
        }
        catch {
            return null;
        }
    }
    normalizeRole(input) {
        if (input === 'owner' || input === 'admin' || input === 'member') {
            return input;
        }
        if (!input || typeof input !== 'object')
            return null;
        const role = input;
        if (role.id === 'owner' || role.id === 'admin' || role.id === 'member')
            return role.id;
        if (role.name === 'owner' || role.name === 'admin' || role.name === 'member')
            return role.name;
        if (role.type === 'owner' || role.type === 'admin' || role.type === 'member')
            return role.type;
        return null;
    }
    parseTargetId(input) {
        const matched = input.match(/\d+/)?.[0];
        return matched ?? '';
    }
    randomMinutes(min = 1, max = 60) {
        return Math.floor(Math.random() * (max - min + 1)) + min;
    }
    parseDurationToken(token) {
        if (typeof token !== 'string')
            return null;
        // 只接受英文/数字单位（[记忆] 新规：指令除自定义外不含汉字）
        const matched = String(token).trim().match(/^(\d+(?:\.\d+)?)\s*(min|mins|minute|minutes|m|hour|hours|h|day|days|d|week|weeks|w)?$/i);
        if (!matched)
            return null;
        const value = parseFloat(matched[1]);
        if (!Number.isFinite(value) || value <= 0)
            return null;
        const unit = (matched[2] || '').toLowerCase();
        let factor = 1;
        if (unit === 'hour' || unit === 'hours' || unit === 'h') {
            factor = 60;
        }
        else if (unit === 'day' || unit === 'days' || unit === 'd') {
            factor = 24 * 60;
        }
        else if (unit === 'week' || unit === 'weeks' || unit === 'w') {
            factor = 7 * 24 * 60;
        }
        return { raw: String(token).trim(), value, hasUnit: !!unit, minutes: Math.ceil(value * factor) };
    }
    async looksLikeMemberInGroup(session, targetIdRaw) {
        const onebot = this.getOneBotApi(session);
        const groupId = this.toGroupId(session);
        const uid = Number(targetIdRaw);
        if (!onebot?.getGroupMemberInfo || groupId == null || !Number.isFinite(uid))
            return false;
        try {
            const info = await onebot.getGroupMemberInfo(groupId, uid, true);
            return !!(info && (info.user_id || info.userId || info.nickname || info.card));
        }
        catch {
            return false;
        }
    }
    isPrivilegedUser(session, role) {
        if (!session?.userId)
            return false;
        if (this.config.allowedUserIds.includes(session.userId))
            return true;
        return role === 'owner' || role === 'admin';
    }
    recordUnauthorizedMuteAttempt(session) {
        const key = `${session.guildId}:${session.userId}`;
        const now = Date.now();
        const windowMinutes = Math.max(1, this.config.unauthorizedMuteWindowMinutes || 10);
        const windowMs = windowMinutes * 60 * 1000;
        const threshold = Math.max(1, this.config.unauthorizedMuteAttemptThreshold || 2);
        const previous = this.unauthorizedMuteAttempts.get(key);
        if (!previous || now - previous.updatedAt > windowMs) {
            this.unauthorizedMuteAttempts.set(key, { count: 1, updatedAt: now });
            return false;
        }
        const next = { count: previous.count + 1, updatedAt: now };
        this.unauthorizedMuteAttempts.set(key, next);
        if (next.count < threshold)
            return false;
        this.unauthorizedMuteAttempts.delete(key);
        return true;
    }
    async isRegularMember(session) {
        if (!session?.userId || !session.guildId || session.platform !== 'onebot')
            return false;
        if (this.config.allowedUserIds.includes(session.userId))
            return false;
        const role = await this.resolveMemberRole(session);
        return role === 'member';
    }
    async shouldSelfGag(session, target) {
        if (!this.config.enableSelfGag)
            return false;
        if (!session?.userId || !session.guildId || session.platform !== 'onebot')
            return false;
        if (this.config.allowedUserIds.includes(session.userId))
            return false;
        const targetId = target ? this.parseTargetId(target) : session.userId;
        if (!targetId || targetId !== session.userId)
            return false;
        return this.isRegularMember(session);
    }
    async selfGag(session, reason) {
        const groupId = this.toGroupId(session);
        const userIdRaw = session.userId ?? '';
        const userId = Number(userIdRaw);
        if (!userIdRaw || !Number.isFinite(userId)) {
            return { ok: false, message: '无法识别当前账号。' };
        }
        if (groupId == null) {
            return { ok: false, message: '请在群聊中执行该命令。' };
        }
        const onebot = this.getOneBotApi(session);
        if (!onebot?.setGroupBan) {
            return { ok: false, message: '当前会话不支持 OneBot 禁言接口。' };
        }
        const minutes = this.randomMinutes(1, 60);
        const duration = minutes * 60;
        const plan = {
            action: 'gag',
            groupId: String(groupId),
            targetId: userIdRaw,
            reason: reason ? `${reason}; minutes=${minutes}` : `minutes=${minutes}`,
        };
        try {
            await onebot.setGroupBan(groupId, userId, duration);
            return { ok: true, message: `已触发口球：${userIdRaw}，随机禁言 ${minutes} 分钟`, plan };
        }
        catch (error) {
            return { ok: false, message: `口球失败: ${String(error)}`, plan };
        }
    }
    async punishUnauthorizedMuteAttempt(session, target) {
        if (!this.config.enableUnauthorizedMutePunish)
            return null;
        if (!session?.userId || !session.guildId || session.platform !== 'onebot')
            return null;
        const targetId = target ? this.parseTargetId(target) : '';
        if (!targetId || targetId === session.userId)
            return null;
        const role = await this.resolveMemberRole(session);
        if (this.isPrivilegedUser(session, role))
            return null;
        if (!this.recordUnauthorizedMuteAttempt(session))
            return null;
        const onebot = this.getOneBotApi(session);
        const groupId = this.toGroupId(session);
        const userId = Number(session.userId);
        if (!onebot?.setGroupBan || groupId == null || !Number.isFinite(userId)) {
            return null;
        }
        const minMinutes = Math.max(1, this.config.unauthorizedMutePunishMinMinutes || 1);
        const maxMinutes = Math.max(minMinutes, this.config.unauthorizedMutePunishMaxMinutes || 10);
        const minutes = this.randomMinutes(minMinutes, maxMinutes);
        const duration = minutes * 60;
        const plan = {
            action: 'punish-unauthorized-mute',
            groupId: String(groupId),
            targetId: session.userId,
            reason: `illegal-mute-attempt; minutes=${minutes}`,
        };
        try {
            await onebot.setGroupBan(groupId, userId, duration);
            return { ok: false, message: `喵~ 乱用禁言指令，已口球 ${minutes} 分钟。`, plan };
        }
        catch (error) {
            return { ok: false, message: `喵~ 检测到乱用禁言指令，但惩罚执行失败：${String(error)}`, plan };
        }
    }
    toGroupId(session) {
        const groupId = Number(session.guildId);
        if (!Number.isFinite(groupId))
            return null;
        return groupId;
    }
    getOneBotApi(session) {
        if (session.platform !== 'onebot')
            return null;
        const onebot = session.onebot;
        return onebot ?? null;
    }
    // ============ AI 引擎所需的宿主能力 ============
    /** 供 AI 引擎抽取图片结构 */
    extractImages(session) {
        return this.extractImageElements(session);
    }
    /** 引用消息只带 messageId 时，用 OneBot get_msg 回查图片 */
    async fetchQuotedImages(session, quote) {
        const id = String(quote?.id || '');
        if (!id)
            return [];
        const onebot = this.getOneBotApi(session);
        if (!onebot?.getMsg)
            return [];
        try {
            const msg = await onebot.getMsg(id);
            const message = msg?.message ?? msg?.data?.message;
            const elements = [];
            let content = '';
            if (Array.isArray(message)) {
                for (const seg of message) {
                    if (seg?.type === 'image') {
                        elements.push({
                            type: 'image',
                            attrs: {
                                src: seg.data?.url || seg.data?.file || '',
                                file: seg.data?.file || '',
                            },
                        });
                    }
                }
            }
            else if (typeof message === 'string') {
                content = message;
            }
            return this.extractImageElements({ content, elements });
        }
        catch (error) {
            this._logger.warn(`[ai] 引用消息取图失败: ${String(error)}`);
            return [];
        }
    }
    /** 供 AI 引擎把图片引用转成 data URL */
    resolveImage(ref, session) {
        return this.resolveImageReferenceToDataUrl(ref, session);
    }
    /** AI 回复发送：支持受控 <at qq="..."/> / <at all/> 渲染；显式指定 quoteId 时一定引用该消息；noQuote 为 true 时强制不引用；默认 smart 模式由上层相关性决策决定 */
    async sendReply(session, text, options = {}) {
        if (!text)
            return;
        const explicitQuoteId = String(options?.quoteId || '').trim();
        const noQuote = Boolean(options?.noQuote);
        const allowAtAll = Boolean(options?.allowAtAll);
        const mode = String(this.config?.aiQuoteReplyMode || 'smart');
        const probability = Math.min(1, Math.max(0, Number(this.config?.aiQuoteReplyProbability ?? 0.5)));
        const quoteId = explicitQuoteId || session.messageId;
        const shouldQuote = !noQuote && !!quoteId && (!!explicitQuoteId
            || mode === 'always'
            || (mode === 'random' && Math.random() < probability));
        const segments = parseAtSegments(String(text), { allowAtAll });
        const hasAt = segments.some((s) => s.type === 'at');
        const bodyElements = hasAt
            ? segments.map((s) => (s.type === 'at' ? koishi_1.h.at(s.id) : koishi_1.h.text(s.text)))
            : [koishi_1.h.text(segments.map((s) => (s.type === 'text' ? s.text : '')).join('') || String(text))];
        if (!bodyElements.length)
            return;
        if (shouldQuote) {
            try {
                await session.send([koishi_1.h.quote(quoteId), ...bodyElements]);
                return;
            }
            catch (error) {
                this._logger.warn(`[ai] quote send failed, fallback to plain: ${String(error)} | ${this.sessionTag(session)}`);
            }
        }
        await session.send(bodyElements.length === 1 ? bodyElements[0] : bodyElements);
    }
    /** 系统提示（例如「冷却中」），不引用原消息、不写入 AI 上下文 */
    async sendNotice(session, text) {
        if (!text)
            return;
        await session.send(koishi_1.h.text(String(text)));
    }
    extractTextForFilter(session) {
        const raw = (session.content ?? '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\[CQ:[^\]]+\]/g, ' ');
        return raw.trim();
    }
    hasTextContent(session) {
        const text = this.extractTextForFilter(session);
        if (text)
            return true;
        // 有的适配器把图片/表情放在 elements 里，content 可能没文字；检查是否有文字元素
        for (const el of session.elements ?? []) {
            if (el.type === 'text' && String(el.text ?? el.content ?? '').trim())
                return true;
        }
        return false;
    }
    hasImageOrFace(session) {
        const content = session.content ?? '';
        if (/\[CQ:(image|face|record|video|flash),/i.test(content))
            return true;
        if (/<img\b/i.test(content))
            return true;
        return (session.elements ?? []).some((el) => {
            const t = String(el?.type ?? '').toLowerCase();
            return t === 'img' || t === 'image' || t === 'face' || t === 'record' || t === 'video' || t === 'flash';
        });
    }
    hasCardMessage(session) {
        const content = session.content ?? '';
        if (/\[CQ:(json|xml),/i.test(content))
            return true;
        const elements = session.elements ?? [];
        return elements.some((el) => el.type === 'json' || el.type === 'xml');
    }
    hasForwardMessage(session) {
        const content = session.content ?? '';
        if (/\[CQ:forward,/i.test(content))
            return true;
        const elements = session.elements ?? [];
        return elements.some((el) => el.type === 'forward');
    }
    normalizeGuildId(guildId) {
        if (!guildId)
            return '';
        const matched = guildId.match(/\d+/)?.[0];
        return matched ?? guildId;
    }
    isDryRun(session) {
        const currentGuild = this.normalizeGuildId(session?.guildId);
        if (currentGuild) {
            const rule = findGroupRule(this.config.groupRules, currentGuild, (value) => this.normalizeGuildId(value));
            if (rule && typeof rule.dryRun === 'boolean')
                return rule.dryRun;
        }
        return Boolean(this.config.dryRun);
    }
    /** 决策/结果/策略存储：优先使用 qqgm-sqlite，未安装时自动回落主插件内置 JSON 存储。 */
    getAgentStore() {
        const db = this.getQqgmDb();
        if (db?.agent)
            return db.agent;
        return this.builtinAgentStore;
    }
    makeDecisionId() {
        const d = new Date();
        const stamp = [
            String(d.getFullYear()).slice(-2),
            String(d.getMonth() + 1).padStart(2, '0'),
            String(d.getDate()).padStart(2, '0'),
        ].join('');
        const rand = Math.random().toString(16).slice(2, 8).toUpperCase().padEnd(6, '0');
        return `D${stamp}-${rand}`;
    }
    emitModerationAction(payload) {
        let decisionId = String(payload?.decisionId || '').trim();
        try {
            const store = this.getAgentStore();
            if (store?.recordDecision && payload?.groupId && payload?.action) {
                const activePolicy = store.getActivePolicyVersion?.('group', String(payload.groupId));
                const saved = store.recordDecision({
                    decisionId: decisionId || undefined,
                    groupId: String(payload.groupId),
                    userId: String(payload.userId || ''),
                    userName: String(payload.userName || ''),
                    messageId: String(payload.messageId || ''),
                    source: String(payload.source || 'ai'),
                    action: String(payload.action),
                    severity: String(payload.severity || 'medium'),
                    durationMin: Number(payload.durationMin || 0),
                    deleted: Boolean(payload.deleted),
                    dryRun: Boolean(payload.dryRun),
                    reason: String(payload.reason || ''),
                    snippet: String(payload.snippet || ''),
                    policyVersion: Number(activePolicy?.version || 0),
                    ticketId: String(payload.ticketId || ''),
                    status: String(payload.status || (payload.dryRun ? 'dry_run' : 'executed')),
                });
                if (saved?.decision_id)
                    decisionId = saved.decision_id;
            }
        }
        catch (err) {
            this._logger.warn(`[agent] 写入决策记录失败: ${String(err)}`);
        }
        try {
            this.events?.emit?.('moderation.action', {
                at: Date.now(),
                ...payload,
                decisionId: decisionId || payload?.actionId || '',
            });
        }
        catch { /* 监控事件失败不影响主流程 */ }
        return decisionId;
    }
    emitModerationApproval(payload) {
        try {
            const store = this.getAgentStore();
            const lookupId = String(payload?.decisionId || payload?.ticketId || '').trim();
            if (store?.addOutcome && lookupId) {
                const st = String(payload?.status || '');
                const typeMap = { approved: 'upheld', rejected: 'rejected', expired: 'expired' };
                const outcomeType = typeMap[st];
                if (outcomeType) {
                    const updated = store.addOutcome(lookupId, {
                        type: outcomeType,
                        operatorId: String(payload?.approverId || 'system'),
                        reason: String(payload?.note || (st === 'rejected' ? '管理员驳回踢人审批' : st === 'expired' ? '审批超时过期' : '管理员同意踢人审批')),
                        updateStatus: st === 'approved' ? 'upheld' : outcomeType,
                    });
                    if (updated && st === 'rejected') {
                        this.scheduleRevocationReflection(updated, String(payload?.note || '管理员驳回踢人审批'));
                    }
                }
            }
        }
        catch (err) {
            this._logger.warn(`[agent] 写入审批结果失败: ${String(err)}`);
        }
        try {
            this.events?.emit?.('moderation.approval', {
                at: Date.now(),
                ...payload,
            });
        }
        catch { /* 监控事件失败不影响主流程 */ }
    }
    resolveModerationPolicy(session) {
        const currentGuild = this.normalizeGuildId(session.guildId);
        const rule = findGroupRule(this.config.groupRules, currentGuild, (value) => this.normalizeGuildId(value));
        const policy = !rule ? {
            bannedWords: this.config.bannedWords,
            strongKeywords: this.config.strongKeywords ?? [],
            whitelistKeywords: [],
            whitelistOnlyOwners: false,
            blockCardMessage: this.config.blockCardMessage,
            blockForwardMessage: this.config.blockForwardMessage,
            autoDeleteViolation: this.config.autoDeleteViolation,
            sendViolationNotice: this.config.sendViolationNotice,
            enableAutoMute: this.config.enableAutoMute,
            autoMuteThreshold: this.config.autoMuteViolationThreshold,
            autoMuteMinutes: this.config.autoMuteMinutes,
            enableAutoKick: this.config.enableAutoKick,
            autoKickThreshold: this.config.autoKickViolationThreshold,
            violationWindowMinutes: this.config.autoViolationWindowMinutes,
            dryRun: Boolean(this.config.dryRun),
            aiModerationEnabled: Boolean(this.config.enableAiModeration),
            aiModerationMode: String(this.config.aiModerationMode || 'all'),
            aiModerationMaxMuteMinutes: Number(this.config.aiModerationMaxMuteMinutes ?? 60),
            aiModerationAllowKickPropose: this.config.aiModerationAllowKickPropose !== false,
        } : {
            bannedWords: rule.bannedWords,
            strongKeywords: (Array.isArray(rule.strongKeywords) && rule.strongKeywords.length)
                ? rule.strongKeywords
                : (this.config.strongKeywords ?? []),
            whitelistKeywords: rule.whitelistKeywords || [],
            whitelistOnlyOwners: rule.whitelistOnlyOwners === true,
            blockCardMessage: rule.blockCardMessage,
            blockForwardMessage: rule.blockForwardMessage,
            autoDeleteViolation: rule.autoDeleteViolation,
            sendViolationNotice: rule.sendViolationNotice,
            enableAutoMute: rule.autoMuteEnabled ?? this.config.enableAutoMute,
            autoMuteThreshold: rule.autoMuteThreshold ?? this.config.autoMuteViolationThreshold,
            autoMuteMinutes: rule.autoMuteMinutes ?? this.config.autoMuteMinutes,
            enableAutoKick: rule.autoKickEnabled ?? this.config.enableAutoKick,
            autoKickThreshold: rule.autoKickThreshold ?? this.config.autoKickViolationThreshold,
            violationWindowMinutes: rule.autoViolationWindowMinutes ?? this.config.autoViolationWindowMinutes,
            dryRun: typeof rule.dryRun === 'boolean' ? rule.dryRun : Boolean(this.config.dryRun),
            aiModerationEnabled: typeof rule.aiModerationEnabled === 'boolean'
                ? rule.aiModerationEnabled
                : Boolean(this.config.enableAiModeration),
            aiModerationMode: String(rule.aiModerationMode || this.config.aiModerationMode || 'all'),
            aiModerationMaxMuteMinutes: Number(rule.aiModerationMaxMuteMinutes ?? this.config.aiModerationMaxMuteMinutes ?? 60),
            aiModerationAllowKickPropose: typeof rule.aiModerationAllowKickPropose === 'boolean'
                ? rule.aiModerationAllowKickPropose
                : (this.config.aiModerationAllowKickPropose !== false),
        };
        const db = this.getQqgmDb();
        if (db && db.getWordRules) {
            try {
                const words = db.getWordRules({ kind: 'group', id: currentGuild });
                policy.bannedWords = words.bannedWords;
                policy.strongKeywords = words.strongKeywords;
                policy.whitelistKeywords = words.whitelistKeywords;
            }
            catch (error) {
                this._logger.warn(`[db] 从 qqgm-sqlite 读取词库失败，使用配置：${String(error)}`);
            }
        }
        return policy;
    }
    /**
     * 违禁词分档默认分值（可通过配置用 "关键词|分值" 或 {keyword,score} 覆盖）
     * 设计原则：单独出现时属于强广告特征的词给高分（可独立触发），
     * 需要组合才能确认的弱特征词给低分（需多条累计）。
     */
    static DEFAULT_BANNED_WORD_SCORES = {
        // 显式广告行为（单条精确命中即可接近/达到阈值）
        '加群': 50, '拉人': 50, '拉群': 50, '互推': 50, '引流': 55,
        '加微信': 55, '加v': 50, '加V': 50, '加qq': 50, '加QQ': 50,
        '扫码进群': 80, '进群领': 60, '加我好友': 50, '私信我': 50,
        '点击链接': 50, '刷单': 60, '躺赚': 60, '日结': 50,
        // 需要组合确认的运营/营销词
        '邀请你': 35, '问卷': 30, '兼职': 40, '赚钱': 35, '赚米': 35,
        '返利': 45, '代理': 30, '招人': 35, '零成本': 40, '速来': 30,
        '福利群': 45, '红包群': 45, '活动群': 40, '转发群': 40,
        '免费领': 50, '免费送': 45, '领红包': 40, '抢红包': 35, '领福利': 40,
        '点击查看': 35, '名额有限': 35,
    };
    static DEFAULT_BANNED_WORD_SCORE = 40;
    normalizeBannedWordEntry(entry) {
        const raw = String(entry ?? '').trim();
        if (!raw)
            return null;
        let keyword = raw;
        let score = null;
        // 支持 "关键词|分值"、全角竖线、逗号、冒号分隔。
        // 分值允许任意位数（有人会写 10000 想让它必触发），最终统一夹到 0..100。
        // 旧版 \d{1,3} 只能匹配 1~3 位，写 1000 以上会解析失败并回落到默认分值，
        // 表现为「加了高分值反而不触发」。
        const m = raw.match(/^(.+?)\s*[|｜,，:：]\s*(\d+)\s*$/);
        if (m) {
            keyword = m[1].trim();
            const parsed = parseInt(m[2], 10);
            if (Number.isFinite(parsed))
                score = Math.max(0, Math.min(100, parsed));
        }
        if (!keyword)
            return null;
        if (score === null) {
            const table = this.constructor.DEFAULT_BANNED_WORD_SCORES || {};
            const hit = Object.keys(table).find((k) => k.toLowerCase() === keyword.toLowerCase());
            score = hit ? table[hit] : this.constructor.DEFAULT_BANNED_WORD_SCORE;
        }
        return { keyword, score };
    }
    normalizeBannedWordList(list) {
        const out = [];
        const seen = new Set();
        for (const entry of list ?? []) {
            let keyword;
            let score;
            if (entry && typeof entry === 'object') {
                keyword = String(entry.keyword ?? entry.word ?? entry.text ?? '').trim();
                const parsed = Number(entry.score ?? entry.weight ?? NaN);
                score = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : null;
                if (keyword && score === null) {
                    const table = this.constructor.DEFAULT_BANNED_WORD_SCORES || {};
                    const hit = Object.keys(table).find((k) => k.toLowerCase() === keyword.toLowerCase());
                    score = hit ? table[hit] : this.constructor.DEFAULT_BANNED_WORD_SCORE;
                }
            }
            else {
                const norm = this.normalizeBannedWordEntry(entry);
                if (!norm)
                    continue;
                keyword = norm.keyword;
                score = norm.score;
            }
            if (!keyword)
                continue;
            const key = keyword.toLowerCase();
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push({ keyword, score });
        }
        return out;
    }
    /**
     * 顺序子序列匹配：关键词的字符按顺序出现在文本中即命中，允许中间隔词。
     * 返回匹配跨度与紧凑度（跨度越接近词长，置信度越高）。
     */
    /**
     * 模糊命中的最低置信度门槛。
     * 短关键词（2~4 字）极易被无关文本凑齐（如「领导说…红色包装袋」凑出「领红包」），
     * 因此对短词要求更高的置信度；长词本身信息量足，门槛可放宽。
     */
    minBannedWordConfidence(keywordLength) {
        if (keywordLength <= 1)
            return 1;
        if (keywordLength <= 2)
            return 0.6;
        if (keywordLength <= 4)
            return 0.65;
        if (keywordLength <= 6)
            return 0.55;
        return 0.45;
    }
    subsequenceMatch(text, keyword) {
        if (!text || !keyword)
            return null;
        const first = text.indexOf(keyword);
        if (first >= 0) {
            return { start: first, end: first + keyword.length, span: keyword.length, ratio: 1, exact: true };
        }
        const chars = Array.from(keyword);
        let pos = 0;
        let start = -1;
        let end = -1;
        for (let i = 0; i < chars.length; i++) {
            const idx = text.indexOf(chars[i], pos);
            if (idx < 0) {
                // 单个字符找不到即判定不命中
                return null;
            }
            if (i === 0)
                start = idx;
            end = idx;
            pos = idx + 1;
        }
        const span = end - start + 1;
        const overflow = span - chars.length;
        // 分散过滤：隔得太开（跨度超过词长 + 8 或 3 倍词长）视为偶然凑齐
        if (span > chars.length * 3 || overflow > 8) {
            return null;
        }
        // 置信度按「词长归一化的溢出」衰减：短词对间隔更敏感
        // 例：领红包(len3) 在「领xxx元红包」(span6,overflow3) → 1-0.25*1 = 0.75
        const confidence = Math.max(0.25, 1 - 0.25 * (overflow / chars.length));
        // 短词需要更高置信度才算命中，避免无关文本偶然凑齐字符
        if (confidence < this.minBannedWordConfidence(chars.length)) {
            return null;
        }
        return { start, end: end + 1, span, overflow, ratio: chars.length / span, confidence, exact: false };
    }
    evaluateBannedWords(text, policy) {
        const words = this.normalizeBannedWordList(policy?.bannedWords ?? []);
        const evaluations = [];
        let total = 0;
        for (const { keyword, score } of words) {
            if (!keyword || keyword.length < 1)
                continue;
            const match = this.subsequenceMatch(text, keyword);
            if (!match)
                continue;
            const confidence = match.exact ? 1 : (match.confidence ?? 0.3);
            const gained = Math.round(score * Math.min(1, confidence) * 100) / 100;
            if (gained <= 0)
                continue;
            total += gained;
            evaluations.push({
                keyword,
                score,
                confidence: Math.round(Math.min(1, confidence) * 100) / 100,
                gained,
                span: match.span,
                exact: !!match.exact,
            });
        }
        evaluations.sort((a, b) => b.gained - a.gained);
        return { total: Math.round(total * 100) / 100, evaluations };
    }
    /**
     * 违禁词白名单豁免检查。
     *
     * 用于「校学生会招新」这类特殊场景：招新文案本身会包含“加群”“群号”等
     * 违禁词，但只要命中白名单关键词（如“宣传部”“纪检部”），就整条跳过违禁词评分。
     *
     * 返回 { keyword, reason } 表示命中并豁免；返回 null 表示未命中。
     */
    async checkWhitelistBypass(session, policy, text) {
        const keywords = (policy?.whitelistKeywords ?? [])
            .map((w) => String(w ?? '').trim())
            .filter(Boolean);
        if (!keywords.length || !text)
            return null;
        const hit = keywords.find((kw) => text.includes(kw));
        if (!hit)
            return null;
        // 可选的权限收紧：仅群主/管理员可用白名单
        if (policy.whitelistOnlyOwners) {
            const role = await this.resolveMemberRole(session);
            if (role !== 'owner' && role !== 'admin') {
                this._logger.info(`[whitelist] 命中「${hit}」但发送者非群主/管理员(role=${role})，不豁免 | ${this.sessionTag(session)}`);
                return null;
            }
        }
        return { keyword: hit, reason: 'whitelist' };
    }
    async detectViolation(session, policy, type = 'message') {
        // 纯图片/表情/贴纸（无实际文字内容）的消息不作为违规处理，避免表情包被当成违禁词
        if (type === 'message' && this.hasImageOrFace(session) && !this.hasTextContent(session)) {
            return null;
        }
        if (policy.blockCardMessage && this.hasCardMessage(session)) {
            return { type: 'card', detail: '检测到卡片消息(json/xml)' };
        }
        if (policy.blockForwardMessage && this.hasForwardMessage(session)) {
            return { type: 'forward', detail: '检测到合并转发消息(forward)' };
        }
        const text = this.extractTextForFilter(session);
        if (!text)
            return null;
        const threshold = Math.max(1, Math.min(100, Number(this.config.bannedWordScoreThreshold ?? 70)));
        // 强关键词：在【白名单豁免之前】判定。命中即可触发管控，白名单不豁免。
        // 用于「有没有美女」这类与招新无关的骚扰/找对象话术——即使消息里带了
        // 「宣传部」等白名单词也照样命中，堵住「附一个白名单词即可绕过管控」的漏洞。
        const strong = this.evaluateBannedWords(text, { bannedWords: policy?.strongKeywords ?? [] });
        if (strong.total >= threshold) {
            const strongTop = strong.evaluations.slice(0, 4)
                .map((item) => `${item.keyword}(+${item.gained}${item.exact ? '' : `/${item.confidence}`})`)
                .join(' ');
            this._logger.info(`[strong] 强关键词评分 ${strong.total}/${threshold}（无视白名单）：${strongTop} | ${this.sessionTag(session)}`);
            return {
                type: 'banned-word',
                detail: `强关键词评分 ${strong.total}/${threshold}（无视白名单）：${strongTop}`,
                assessment: strong,
                strong: true,
            };
        }
        // 白名单豁免：命中白名单关键词则跳过违禁词评分（招新等允许的宣传场景）。
        // 注意：卡片/合并转发的拦截在上面已判定，白名单只豁免「违禁词」，不放过卡片类消息。
        const bypass = await this.checkWhitelistBypass(session, policy, text);
        if (bypass) {
            this._logger.info(`[whitelist] 命中「${bypass.keyword}」，跳过违禁词管控 | ${this.sessionTag(session)}`);
            return null;
        }
        const assessment = this.evaluateBannedWords(text, policy);
        if (assessment.total >= threshold) {
            const top = assessment.evaluations.slice(0, 4)
                .map((item) => `${item.keyword}(+${item.gained}${item.exact ? '' : `/${item.confidence}`})`)
                .join(' ');
            return {
                type: 'banned-word',
                detail: `违禁词评分 ${assessment.total}/${threshold}：${top}`,
                assessment,
            };
        }
        return null;
    }
    async deleteMessage(session, policy) {
        const dryRun = typeof policy?.dryRun === 'boolean' ? policy.dryRun : this.isDryRun(session);
        if (dryRun) {
            this._logger.info(`[moderation][dry-run] 模拟撤回 msg=${session?.messageId || '-'} | ${this.sessionTag(session)}`);
            return false;
        }
        const messageId = session?.messageId;
        if (!messageId)
            return false;
        const res = await execDeleteMessage(session, String(session.channelId || session.guildId || ''), String(messageId));
        if (!res.ok) {
            this._logger.warn(`[moderation] 撤回失败: ${String(res.error || 'unknown')} | ${this.sessionTag(session)}`);
            return false;
        }
        return true;
    }
    async shouldExemptViolationPunish(session) {
        if (!session?.userId || !session.guildId || session.platform !== 'onebot')
            return true;
        if (session.bot?.selfId && session.userId === String(session.bot.selfId))
            return true;
        if (this.config.allowedUserIds.includes(session.userId))
            return true;
        const role = await this.resolveMemberRole(session);
        return role === 'owner' || role === 'admin';
    }
    recordViolation(session, policy) {
        const key = `${session.guildId}:${session.userId}`;
        const windowMs = Math.max(1, policy.violationWindowMinutes || 60) * 60 * 1000;
        const now = Date.now();
        const prev = this.violationRecords.get(key);
        let count = 1;
        if (prev && now - prev.lastAt <= windowMs) {
            count = (prev.count || 0) + 1;
        }
        this.violationRecords.set(key, { count, lastAt: now });
        return count;
    }
    clearViolationRecord(session) {
        this.violationRecords.delete(`${session.guildId}:${session.userId}`);
    }
    async autoModerationPunish(session, policy) {
        if (session.platform !== 'onebot')
            return null;
        if (await this.shouldExemptViolationPunish(session))
            return null;
        const count = this.recordViolation(session, policy);
        const onebot = this.getOneBotApi(session);
        const groupId = this.toGroupId(session);
        const userId = Number(session.userId);
        if (!onebot?.setGroupBan || groupId == null || !Number.isFinite(userId)) {
            return { ok: false, action: 'none', count, message: '当前会话不支持自动处理接口，仅记录违规计数。' };
        }
        const kickThreshold = Math.max(1, Math.floor(policy.autoKickThreshold || 5));
        const muteThreshold = Math.max(1, Math.floor(policy.autoMuteThreshold || 3));
        if (policy.enableAutoKick && count >= kickThreshold && onebot?.setGroupKick) {
            try {
                await onebot.setGroupKick(groupId, userId, false);
                this.clearViolationRecord(session);
                // 触发踢出 → 加入本群黑名单
                await this.recordKickToBlacklist(session, String(userId));
                return { ok: true, action: 'auto-kick', count, message: `累计违规 ${count} 次，已自动移出群聊。` };
            }
            catch (error) {
                return { ok: false, action: 'auto-kick', count, message: `自动移出群聊失败: ${String(error)}` };
            }
        }
        if (policy.enableAutoMute && count >= muteThreshold) {
            const requested = Math.max(1, Math.floor(policy.autoMuteMinutes || 10));
            const minutes = Math.min(requested, 43200);
            const duration = minutes * 60;
            try {
                await onebot.setGroupBan(groupId, userId, duration);
                return { ok: true, action: 'auto-mute', count, minutes, message: `累计违规 ${count} 次，已自动禁言 ${minutes} 分钟。` };
            }
            catch (error) {
                return { ok: false, action: 'auto-mute', count, message: `自动禁言失败: ${String(error)}` };
            }
        }
        return { ok: true, action: 'none', count, message: `累计违规 ${count} 次（自动禁言线 ${muteThreshold} 次 / 自动踢人线 ${kickThreshold} 次）。` };
    }
    /**
     * 自定义命令处理器：整条消息与触发词完全一致（忽略首尾空白）即回复预设内容。
     * 触发词约定用方括号包裹（如 [签到]）。命中后返回 true，调用方据此跳过后续
     * 违禁词管控与 AI 回复（自定义命令完全不走 AI）。
     */
    async handleCustomCommand(session) {
        const list = Array.isArray(this.config.customCommands) ? this.config.customCommands : [];
        if (!list.length)
            return false;
        const text = this.getMessageText(session).trim();
        if (!text)
            return false;

        const guildId = this.normalizeGuildId(session.guildId);
        const cmd = list.find((c) => {
            if (!c || c.enabled === false)
                return false;
            const trigger = String(c.trigger ?? '').trim();
            if (!trigger || trigger !== text)
                return false;
            const groups = (c.groups ?? []).map((g) => this.normalizeGuildId(g)).filter(Boolean);
            return !groups.length || groups.includes(guildId);
        });
        if (!cmd)
            return false;

        // 冷却
        const cd = Number(cmd.cooldownSeconds || 0);
        if (cd > 0) {
            const key = `${guildId}:${cmd.trigger}`;
            if (!this._customCmdAt)
                this._customCmdAt = new Map();
            const last = this._customCmdAt.get(key) ?? 0;
            const left = Math.ceil((cd * 1000 - (Date.now() - last)) / 1000);
            if (left > 0) {
                if (cmd.logHit !== false)
                    this._logger.info(`[custom-cmd] 「${cmd.trigger}」冷却中(剩余 ${left}s) | ${this.sessionTag(session)}`);
                return true;    // 命中但冷却中，同样不交给 AI
            }
            this._customCmdAt.set(key, Date.now());
        }

        const replies = (cmd.replies ?? []).map((r) => String(r ?? '')).filter(Boolean);
        if (!replies.length) {
            this._logger.warn(`[custom-cmd] 「${cmd.trigger}」未配置回复内容 | ${this.sessionTag(session)}`);
            return true;
        }

        // 多回复：随机 或 轮换
        let raw;
        if (replies.length === 1) {
            raw = replies[0];
        }
        else if (cmd.randomReply === true) {
            raw = replies[Math.floor(Math.random() * replies.length)];
        }
        else {
            const key = `${guildId}:${cmd.trigger}`;
            if (!this._customCmdIdx)
                this._customCmdIdx = new Map();
            const i = (this._customCmdIdx.get(key) ?? 0) % replies.length;
            this._customCmdIdx.set(key, i + 1);
            raw = replies[i];
        }

        try {
            const parts = [];
            if (cmd.quote && session.messageId)
                parts.push(koishi_1.h.quote(session.messageId));
            // 变量占位符：{user} 昵称 / {at} @发送者 / {group} 群号
            const name = this.getDisplayName(session);
            let seg = raw;
            let guard = 0;
            while (guard++ < 20) {
                const atIdx = seg.indexOf('{at}');
                const userIdx = seg.indexOf('{user}');
                const groupIdx = seg.indexOf('{group}');
                const cands = [
                    atIdx >= 0 ? { i: atIdx, k: 'at' } : null,
                    userIdx >= 0 ? { i: userIdx, k: 'user' } : null,
                    groupIdx >= 0 ? { i: groupIdx, k: 'group' } : null,
                ].filter(Boolean).sort((a, b) => a.i - b.i);
                if (!cands.length)
                    break;
                const first = cands[0];
                if (first.k === 'at') {
                    if (seg.slice(0, first.i))
                        parts.push(koishi_1.h.text(seg.slice(0, first.i)));
                    parts.push(koishi_1.h.at(session.userId));
                    seg = seg.slice(first.i + 4);
                }
                else if (first.k === 'user') {
                    if (seg.slice(0, first.i))
                        parts.push(koishi_1.h.text(seg.slice(0, first.i)));
                    parts.push(koishi_1.h.text(name));
                    seg = seg.slice(first.i + 6);
                }
                else {
                    if (seg.slice(0, first.i))
                        parts.push(koishi_1.h.text(seg.slice(0, first.i)));
                    parts.push(koishi_1.h.text(String(session.guildId ?? '')));
                    seg = seg.slice(first.i + 7);
                }
            }
            if (seg)
                parts.push(koishi_1.h.text(seg));
            if (!parts.length)
                parts.push(koishi_1.h.text(raw));

            await session.send(parts);
            if (cmd.logHit !== false)
                this._logger.info(`[custom-cmd] 命中「${cmd.trigger}」已回复 | ${this.sessionTag(session)}`);
        }
        catch (error) {
            this._logger.warn(`[custom-cmd] 「${cmd.trigger}」回复失败: ${String(error)} | ${this.sessionTag(session)}`);
        }
        return true;
    }
    /**
     * 读取指令前缀配置（带默认值）。
     */
    cmdPrefix(key, def) {
        const v = this.config ? this.config[key] : undefined;
        return (typeof v === 'string' && v.trim()) ? v.trim() : def;
    }
    /**
     * 统一指令路由器：所有指令均为「方括号直连」语法，如 [mute] 12345 10 广告。
     * 命中并处理返回 true（不再走后续管控与 AI）。
     */
    async routeBracketCommand(session) {
        const raw = (session.content || '').replace(/<at\b[^>]*\/?>/gi, ' ').trim();
        if (!raw.startsWith('['))
            return false;
        const m = raw.match(/^\[([^\]\s]+)\]\s*([\s\S]*)$/);
        if (!m)
            return false;
        const name = `[${m[1]}]`;
        const rest = (m[2] || '').trim();
        // @ 到的目标（可代替 QQ 号）
        const mentions = this.extractMentionedTargets(session);

        // 菜单：单独发送 [bot]
        if (name === this.cmdPrefix('command', '[bot]')) {
            if (!rest) {
                await this.sendCommandMenu(session);
                return true;
            }
            if (await this.handleReminderCommand(session, rest))
                return true;
            return false;
        }
        if (name === this.cmdPrefix('cmdMute', '[mute]'))
            return this.execMute(session, rest, mentions);
        if (name === this.cmdPrefix('cmdUnmute', '[unmute]'))
            return this.execUnmute(session, rest, mentions);
        if (name === this.cmdPrefix('cmdKick', '[kick]'))
            return this.execKick(session, rest, mentions);
        // 记忆：统一使用 [memory]（旧 [记忆] 写法已废弃）
        if (name === this.cmdPrefix('cmdMemory', '[memory]'))
            return this.execMemory(session, rest);
        if (name === this.cmdPrefix('cmdBan', '[ban]'))
            return this.execBanAdd(session, rest, mentions);
        if (name === this.cmdPrefix('cmdUnban', '[unban]'))
            return this.execUnban(session, rest, mentions);
        if (name === this.cmdPrefix('cmdBanList', '[banlist]')) {
            await this.execBanList(session);
            return true;
        }
        if (name === this.cmdPrefix('cmdCustom', '[custom]')) {
            await this.sendCustomCommandList(session);
            return true;
        }
        // 新增信息查询 / 扩展群管 / 群娱乐互动指令（与 AI 工具共用底层实现）
        if (name === this.cmdPrefix('cmdMember', '[member]'))
            return this.execMemberQueryCommand(session, rest);
        if (name === this.cmdPrefix('cmdGroupInfo', '[groupinfo]'))
            return this.execGroupInfoCommand(session, rest);
        if (name === this.cmdPrefix('cmdNotice', '[notice]'))
            return this.execNoticeCommand(session, rest);
        if (name === this.cmdPrefix('cmdWholeBan', '[wholeban]'))
            return this.execWholeBanCommand(session, rest);
        if (name === this.cmdPrefix('cmdEssence', '[essence]'))
            return this.execEssenceCommand(session, rest);
        if (name === this.cmdPrefix('cmdCard', '[card]'))
            return this.execCardCommand(session, rest, mentions);
        if (name === this.cmdPrefix('cmdGroupName', '[groupname]'))
            return this.execGroupNameCommand(session, rest);
        if (name === this.cmdPrefix('cmdTitle', '[title]'))
            return this.execTitleCommand(session, rest, mentions);
        if (name === this.cmdPrefix('cmdReact', '[react]'))
            return this.execReactCommand(session, rest);
        if (name === this.cmdPrefix('cmdPoke', '[poke]'))
            return this.execPokeCommand(session, rest, mentions);
        if (name === this.cmdPrefix('cmdLike', '[like]'))
            return this.execLikeCommand(session, rest, mentions);
        // 插件信息：单独发送 [Version]
        if (name === this.cmdPrefix('cmdVersion', '[Version]')) {
            await this.sendVersionInfo(session);
            return true;
        }
        return false;
    }
    /**
     * 指令菜单：行首用中文介绍功能名称，指令本身保持英文（[记忆] 新规）。
     * 记忆查询紧跟在记忆保存之后；冒号后留一个空行，避免标题与条目挤在一起。
     */
    async sendCommandMenu(session) {
        const P = (k, d) => this.cmdPrefix(k, d);
        const funOn = this.config?.enableFunInteractionTools !== false;
        const lines = [
            '禁言 ' + P('cmdMute', '[mute]') + ' qq time reason',
            '解除禁言 ' + P('cmdUnmute', '[unmute]') + ' qq reason',
            '全体禁言 ' + P('cmdWholeBan', '[wholeban]') + ' on/off',
            '发/查群公告 ' + P('cmdNotice', '[notice]') + ' content | list',
            '设/删精华 ' + P('cmdEssence', '[essence]') + ' add/del（引用消息）',
            '改群名片 ' + P('cmdCard', '[card]') + ' qq card',
            '改群名 ' + P('cmdGroupName', '[groupname]') + ' name',
            '设头衔 ' + P('cmdTitle', '[title]') + ' qq title',
            '查群成员 ' + P('cmdMember', '[member]') + ' keyword',
            '查群信息 ' + P('cmdGroupInfo', '[groupinfo]') + ' info/notice/essence/shut/honor',
            '记忆保存 ' + P('cmdMemory', '[memory]') + ' content',
            '记忆查询 ' + P('cmdMemory', '[memory]') + ' search keyword',
            '记忆归纳 ' + P('cmdMemory', '[memory]') + ' summarize',
            '记忆整理 ' + P('cmdMemory', '[memory]') + ' organize',
            '拉黑 ' + P('cmdBan', '[ban]') + ' qq reason',
            '解除拉黑 ' + P('cmdUnban', '[unban]') + ' qq reason',
            '黑名单查询 ' + P('cmdBanList', '[banlist]'),
            '自定义指令集 ' + P('cmdCustom', '[custom]'),
            '踢人 ' + P('cmdKick', '[kick]') + ' qq reason',
            ...(funOn ? [
                '贴表情 ' + P('cmdReact', '[react]') + ' emoji（引用消息）',
                '戳一戳 ' + P('cmdPoke', '[poke]') + ' qq/@',
                '点赞 ' + P('cmdLike', '[like]') + ' qq/@ [times]',
            ] : []),
            '插件信息 ' + P('cmdVersion', '[Version]'),
        ];
        await session.send(this.styleText(
            '可用指令（同样支持直接对话让 AI 调用）：\n\n' + lines.join('\n')
        ));
    }
    /** 群娱乐互动开关状态 */
    isFunInteractionEnabled() {
        return this.config?.enableFunInteractionTools !== false;
    }
    /** 获取娱乐冷却状态 */
    getFunCooldown() {
        if (!this._funCooldown)
            this._funCooldown = createFunCooldownState();
        return this._funCooldown;
    }
    /** 解析指令目标 QQ（优先 @，其次首个数字参数） */
    resolveTargetFromArgs(rest, mentions) {
        const firstMention = Array.isArray(mentions) && mentions.length ? String(mentions[0]).replace(/\D/g, '') : '';
        const trimmed = String(rest || '').trim();
        const m = trimmed.match(/^(\d{4,15})(?:\s+([\s\S]*))?$/);
        if (m)
            return { target: m[1], tail: String(m[2] || '').trim() };
        if (firstMention)
            return { target: firstMention, tail: trimmed };
        return { target: '', tail: trimmed };
    }
    async execMemberQueryCommand(session, rest) {
        if (!session?.guildId)
            return true;
        const kw = String(rest || '').trim();
        if (!kw) {
            await session.send(this.styleText('用法：[member] 昵称/群名片/QQ关键词'));
            return true;
        }
        const fetched = await fetchGroupMembers(session, session.guildId);
        if (!fetched.ok) {
            await session.send(this.styleText(`查询失败：${fetched.error || '未知错误'}`));
            return true;
        }
        const hits = filterGroupMembers(fetched.members, kw, 8);
        if (!hits.length) {
            await session.send(this.styleText(`未找到匹配「${kw}」的群成员。`));
            return true;
        }
        const lines = hits.map((m) => `- ${m.card || m.nickname || m.userId}（QQ: ${m.userId}，角色: ${m.role}）`);
        await session.send(this.styleText(`找到 ${hits.length} 位成员：\n${lines.join('\n')}`));
        return true;
    }
    async execGroupInfoCommand(session, rest) {
        if (!session?.guildId)
            return true;
        const sub = String(rest || 'info').trim().toLowerCase().split(/\s+/)[0] || 'info';
        const gid = String(session.guildId);
        if (sub === 'info') {
            const res = await fetchGroupInfo(session, gid);
            if (!res.ok) {
                await session.send(this.styleText(`查询群信息失败：${res.error || '未知错误'}`));
                return true;
            }
            const d = res.data || {};
            await session.send(this.styleText(`群名：${d.group_name || d.name || '未知'}\n群号：${d.group_id || gid}\n人数：${d.member_count ?? '?'}/${d.max_member_count ?? '?'}`));
            return true;
        }
        if (sub === 'notice' || sub === 'notices') {
            const res = await fetchGroupNotices(session, gid);
            if (!res.ok) {
                await session.send(this.styleText(`查询群公告失败：${res.error || '未知错误'}`));
                return true;
            }
            const list = Array.isArray(res.data) ? res.data : (Array.isArray(res.data?.notices) ? res.data.notices : []);
            if (!list.length) {
                await session.send(this.styleText('当前暂无群公告。'));
                return true;
            }
            const lines = list.slice(0, 5).map((n, i) => `${i + 1}. ${String(n?.message?.text ?? n?.content ?? n?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)}`);
            await session.send(this.styleText(`最近群公告：\n${lines.join('\n')}`));
            return true;
        }
        if (sub === 'essence') {
            const res = await fetchEssenceMessages(session, gid);
            if (!res.ok) {
                await session.send(this.styleText(`查询精华消息失败：${res.error || '未知错误'}`));
                return true;
            }
            const list = Array.isArray(res.data) ? res.data : [];
            if (!list.length) {
                await session.send(this.styleText('当前暂无精华消息。'));
                return true;
            }
            const lines = list.slice(0, 6).map((item, i) => {
                const txt = Array.isArray(item?.content)
                    ? item.content.map((seg) => seg?.data?.text || (seg?.type ? `[${seg.type}]` : '')).join('')
                    : String(item?.content || '');
                return `${i + 1}. ${item.sender_nick || item.sender_id}: ${txt.replace(/\s+/g, ' ').trim().slice(0, 80)}`;
            });
            await session.send(this.styleText(`精华消息（最近 ${lines.length} 条）：\n${lines.join('\n')}`));
            return true;
        }
        if (sub === 'shut' || sub === 'shut_list') {
            const res = await fetchGroupShutList(session, gid);
            if (!res.ok) {
                await session.send(this.styleText(`查询禁言列表失败：${res.error || '未知错误'}`));
                return true;
            }
            const list = Array.isArray(res.data) ? res.data : [];
            if (!list.length) {
                await session.send(this.styleText('当前群内没有被禁言的成员。'));
                return true;
            }
            const lines = list.slice(0, 10).map((it) => `- ${it.cardName || it.nick || it.nickname || it.uin || it.user_id}（${it.uin || it.user_id}）`);
            await session.send(this.styleText(`当前禁言成员（${list.length} 人）：\n${lines.join('\n')}`));
            return true;
        }
        if (sub === 'honor') {
            const res = await fetchGroupHonorInfo(session, gid, 'all');
            if (!res.ok) {
                await session.send(this.styleText(`查询群荣誉失败：${res.error || '未知错误'}`));
                return true;
            }
            const d = res.data || {};
            const talk = d.current_talkative;
            const talkLine = talk ? `龙王：${talk.nickname || talk.user_id}（蝉联 ${talk.day_count ?? '?'} 天）` : '龙王：暂无';
            await session.send(this.styleText(`群荣誉概览：\n${talkLine}`));
            return true;
        }
        await session.send(this.styleText('用法：[groupinfo] info | notice | essence | shut | honor'));
        return true;
    }
    async execNoticeCommand(session, rest) {
        if (!session?.guildId)
            return true;
        const text = String(rest || '').trim();
        if (!text || text.toLowerCase() === 'list')
            return this.execGroupInfoCommand(session, 'notice');
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized)
            return this.denyAdmin(session, '只有群主、管理员或插件主人可以发布群公告。');
        const res = await execSendGroupNotice(session, session.guildId, text);
        await session.send(this.styleText(res.ok ? '群公告已发布。' : `发布群公告失败：${res.error || '未知错误'}`));
        return true;
    }
    async execWholeBanCommand(session, rest) {
        if (!session?.guildId)
            return true;
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized)
            return this.denyAdmin(session, '只有群主、管理员或插件主人可以开关全体禁言。');
        const arg = String(rest || '').trim().toLowerCase();
        if (arg !== 'on' && arg !== 'off' && arg !== '开' && arg !== '关') {
            await session.send(this.styleText('用法：[wholeban] on / off'));
            return true;
        }
        const enable = arg === 'on' || arg === '开';
        const res = await execGroupWholeBan(session, session.guildId, enable);
        await session.send(this.styleText(res.ok ? (enable ? '已开启全体禁言。' : '已解除全体禁言。') : `操作失败：${res.error || '未知错误'}`));
        return true;
    }
    async execEssenceCommand(session, rest) {
        if (!session?.guildId)
            return true;
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized)
            return this.denyAdmin(session, '只有群主、管理员或插件主人可以管理精华消息。');
        const arg = String(rest || 'add').trim().toLowerCase();
        const mid = String(session.quote?.id || '').trim();
        if (!mid) {
            await session.send(this.styleText('请先引用目标消息再发送 [essence] add 或 [essence] del。'));
            return true;
        }
        const add = arg !== 'del' && arg !== 'remove' && arg !== '删';
        const res = await execEssenceMessage(session, mid, add);
        await session.send(this.styleText(res.ok ? (add ? '已设为精华消息。' : '已移出精华消息。') : `操作失败：${res.error || '未知错误'}`));
        return true;
    }
    async execCardCommand(session, rest, mentions) {
        if (!session?.guildId)
            return true;
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized)
            return this.denyAdmin(session, '只有群主、管理员或插件主人可以修改群名片。');
        const { target, tail } = this.resolveTargetFromArgs(rest, mentions);
        if (!target) {
            await session.send(this.styleText('用法：[card] QQ/@ 新群名片（留空则清空名片）'));
            return true;
        }
        const res = await execSetGroupCard(session, session.guildId, target, tail);
        await session.send(this.styleText(res.ok ? (tail ? `已将 ${target} 的群名片修改为「${tail}」。` : `已清空 ${target} 的群名片。`) : `修改群名片失败：${res.error || '未知错误'}`));
        return true;
    }
    async execGroupNameCommand(session, rest) {
        if (!session?.guildId)
            return true;
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized)
            return this.denyAdmin(session, '只有群主、管理员或插件主人可以修改群名。');
        const name = String(rest || '').trim();
        if (!name) {
            await session.send(this.styleText('用法：[groupname] 新群名'));
            return true;
        }
        const res = await execSetGroupName(session, session.guildId, name);
        await session.send(this.styleText(res.ok ? `群名已修改为「${name}」。` : `修改群名失败：${res.error || '未知错误'}`));
        return true;
    }
    async execTitleCommand(session, rest, mentions) {
        if (!session?.guildId)
            return true;
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized)
            return this.denyAdmin(session, '只有群主、管理员或插件主人可以设置专属头衔。');
        const { target, tail } = this.resolveTargetFromArgs(rest, mentions);
        if (!target) {
            await session.send(this.styleText('用法：[title] QQ/@ 头衔内容'));
            return true;
        }
        const res = await execSetGroupSpecialTitle(session, session.guildId, target, tail);
        await session.send(this.styleText(res.ok ? `已将 ${target} 的头衔设为「${tail}」。` : `设置头衔失败：${res.error || '未知错误'}`));
        return true;
    }
    async execReactCommand(session, rest) {
        if (!session?.guildId)
            return true;
        if (!this.isFunInteractionEnabled()) {
            await session.send(this.styleText('当前未开启群娱乐互动功能（可在「娱乐设置」中开启）。'));
            return true;
        }
        const emoji = String(rest || '').trim();
        const mid = String(session.quote?.id || session.messageId || '').trim();
        if (!emoji) {
            await session.send(this.styleText('用法：引用一条消息并发送 [react] 赞 / 爱心 / 笑哭 / 狗头 / 表情ID'));
            return true;
        }
        const cdMs = Math.max(0, Number(this.config?.funInteractionCooldownSeconds ?? 15) * 1000);
        const check = this.getFunCooldown().checkAndMark(`${session.guildId}:react:${mid}:${emoji}`, Math.min(cdMs, 5000));
        if (!check.ok) {
            await session.send(this.styleText(`贴表情冷却中，请 ${check.waitSec} 秒后再试。`));
            return true;
        }
        const res = await execMessageReaction(session, session.guildId, mid, emoji, true);
        if (!res.ok)
            await session.send(this.styleText(`贴表情失败：${res.error || '未知错误'}`));
        return true;
    }
    async execPokeCommand(session, rest, mentions) {
        if (!session?.guildId)
            return true;
        if (!this.isFunInteractionEnabled()) {
            await session.send(this.styleText('当前未开启群娱乐互动功能（可在「娱乐设置」中开启）。'));
            return true;
        }
        const { target } = this.resolveTargetFromArgs(rest, mentions);
        const uid = target || String(session.userId || '').replace(/\D/g, '');
        if (!uid) {
            await session.send(this.styleText('用法：[poke] QQ/@'));
            return true;
        }
        const cdMs = Math.max(0, Number(this.config?.funInteractionCooldownSeconds ?? 15) * 1000);
        const check = this.getFunCooldown().checkAndMark(`${session.guildId}:poke:${uid}`, cdMs);
        if (!check.ok) {
            await session.send(this.styleText(`戳一戳冷却中，请 ${check.waitSec} 秒后再试。`));
            return true;
        }
        const res = await execGroupPoke(session, session.guildId, uid);
        if (!res.ok)
            await session.send(this.styleText(`戳一戳失败：${res.error || '未知错误'}`));
        return true;
    }
    async execLikeCommand(session, rest, mentions) {
        if (!session?.guildId)
            return true;
        if (!this.isFunInteractionEnabled()) {
            await session.send(this.styleText('当前未开启群娱乐互动功能（可在「娱乐设置」中开启）。'));
            return true;
        }
        const { target, tail } = this.resolveTargetFromArgs(rest, mentions);
        const uid = target || String(session.userId || '').replace(/\D/g, '');
        const times = Math.max(1, Math.min(10, Math.floor(Number(tail) || 1)));
        if (!uid) {
            await session.send(this.styleText('用法：[like] QQ/@ [次数]'));
            return true;
        }
        const cdMs = Math.max(30000, Number(this.config?.funInteractionCooldownSeconds ?? 15) * 1000);
        const check = this.getFunCooldown().checkAndMark(`${session.guildId}:like:${uid}`, cdMs);
        if (!check.ok) {
            await session.send(this.styleText(`点赞冷却中，请 ${check.waitSec} 秒后再试。`));
            return true;
        }
        const res = await execSendLike(session, uid, times);
        await session.send(this.styleText(res.ok ? `已给 ${uid} 点赞 ${times} 次。` : `点赞失败：${res.error || '未知错误'}`));
        return true;
    }
    /** 自定义指令集：列出当前生效的自定义命令；没有配置时明确提示暂无指令 */
    async sendCustomCommandList(session) {
        const list = (Array.isArray(this.config.customCommands) ? this.config.customCommands : [])
            .filter((c) => c && c.enabled !== false && String(c.trigger || '').trim());
        if (!list.length) {
            await session.send(this.styleText('目前还没有指令。'));
            return;
        }
        const lines = list.map((c) => `${String(c.trigger).trim()} → ${(c.replies || []).length} 条回复`);
        await session.send(this.styleText(`自定义指令集（共 ${list.length} 条）：\n${lines.join('\n')}`));
    }
    /**
     * [Version]：查看插件信息（当前版本、作者、仓库与 npm 地址）。
     * 版本号与仓库地址从 package.json 读取，避免发版时忘记同步。
     */
    async sendVersionInfo(session) {
        let version = 'unknown';
        let repoUrl = '';
        let npmUrl = 'https://www.npmjs.com/package/@nestim/koishi-plugin-qq-group-manager';
        try {
            const pkg = require('../package.json');
            if (pkg && pkg.version)
                version = String(pkg.version);
            const rawRepo = (pkg && pkg.repository && pkg.repository.url) || '';
            repoUrl = String(rawRepo).replace(/^git\+/, '').replace(/\.git$/, '');
            const rawHome = (pkg && pkg.homepage) || '';
            if (!repoUrl && rawHome)
                repoUrl = String(rawHome).replace(/#.*$/, '');
        }
        catch (error) {
            this._logger.warn(`[version] 读取 package.json 失败: ${String(error)}`);
        }
        const lines = [
            '【插件信息】',
            `当前版本：${version}`,
            '作者：Nestim',
        ];
        if (repoUrl)
            lines.push(`GitHub：${repoUrl}`);
        lines.push(`npm：${npmUrl}`);
        await session.send(this.styleText(lines.join('\n')));
        this.logCommandResult('version', { ok: true, message: 'version info sent' }, session, { version });
    }
    /** 权限不足提示 */
    async denyAdmin(session, message) {
        await session.send(this.styleText(message || '你没有权限执行该操作。'));
        return true;
    }
    /**
     * 群管指令的统一鉴权（两步）：
     *   ① authorizeCommand —— 判定「谁在操作」：账号白名单 / 群主 / 群管理员；
     *   ② canUseAdminCommand —— 确认「bot 在该群是否具备管理能力」。
     *
     * 此前方括号指令只做了第②步，导致 allowedUserIds / allowGroupOwner /
     * allowGroupAdmin 对 mute/unmute/kick/ban/unban 完全失效：配置里允许群主操作，
     * 但只要 bot 不是群主就会被拒；反过来当 bot 是群主时，任何群成员都能踢人。
     */
    async authorizeModerationAction(command, session) {
        const auth = await this.authorizeCommand(command, session);
        if (!auth.ok) {
            this._logger.warn(`[auth:${command}] 拒绝（操作者权限不足）: ${auth.message} | ${this.sessionTag(session)}`);
            return { ok: false, message: auth.userMessage || '你没有权限执行该操作。' };
        }
        const capability = await this.canUseAdminCommand(session);
        if (!capability.ok) {
            this._logger.warn(`[auth:${command}] 拒绝（bot 无管理能力）: ${capability.message} | ${this.sessionTag(session)}`);
            return { ok: false, message: capability.userMessage || '你没有权限执行该操作。' };
        }
        return { ok: true, message: auth.message };
    }
    /** [mute] qq号|@某人 时长 [原因] */
    async execMute(session, rest, mentions = []) {
        const tokens = rest.split(/\s+/).filter(Boolean);
        // 目标：优先取显式 qq号（纯数字），否则用 @ 到的第一个人
        let target = '';
        let consumed = 0;
        if (tokens[0] && /^\d{5,12}$/.test(tokens[0])) {
            target = tokens[0];
            consumed = 1;
        }
        else if (mentions.length) {
            target = mentions[0];
            consumed = 0;   // @ 不在 tokens 里（已从 content 剥离）
        }
        if (!target) {
            await session.send(this.styleText(`用法：${this.cmdPrefix('cmdMute', '[mute]')} qq|@user duration [reason]（时长如 10 / 10m / 1h / 1d）`));
            return true;
        }
        const remaining = tokens.slice(consumed);
        let minutes = null;
        let reason = '';
        if (remaining[0]) {
            const d = this.parseDurationToken(remaining[0]);
            if (d) {
                minutes = d.minutes;
                reason = remaining.slice(1).join(' ');
            }
            else {
                reason = remaining.join(' ');
            }
        }
        if (minutes == null) {
            await session.send(this.styleText('请给出有效的禁言时长，例如：10 / 10m / 1h / 1d。'));
            return true;
        }
        const auth = await this.authorizeModerationAction('mute', session);
        if (!auth.ok)
            return this.denyAdmin(session, auth.message);
        const r = await this.mute(session, target, minutes, reason);
        await session.send(this.styleText(r.message));
        this._logger.info(`[cmd:mute] target=${target} minutes=${minutes} byMention=${consumed === 0 && !!mentions.length} | ${this.sessionTag(session)}`);
        return true;
    }
    /** [unmute] qq号|@某人 [原因] */
    async execUnmute(session, rest, mentions = []) {
        const tokens = rest.split(/\s+/).filter(Boolean);
        let target = '';
        let consumed = 0;
        if (tokens[0] && /^\d{5,12}$/.test(tokens[0])) {
            target = tokens[0];
            consumed = 1;
        }
        else if (mentions.length) {
            target = mentions[0];
        }
        if (!target) {
            await session.send(this.styleText(`用法：${this.cmdPrefix('cmdUnmute', '[unmute]')} qq号|@某人 原因（原因选填）`));
            return true;
        }
        const auth = await this.authorizeModerationAction('unmute', session);
        if (!auth.ok)
            return this.denyAdmin(session, auth.message);
        const r = await this.unmute(session, target, tokens.slice(consumed).join(' '));
        await session.send(this.styleText(r.message));
        this._logger.info(`[cmd:unmute] target=${target} | ${this.sessionTag(session)}`);
        return true;
    }
    /** [kick] qq号|@某人 [原因] */
    async execKick(session, rest, mentions = []) {
        const tokens = rest.split(/\s+/).filter(Boolean);
        let target = '';
        let consumed = 0;
        if (tokens[0] && /^\d{5,12}$/.test(tokens[0])) {
            target = tokens[0];
            consumed = 1;
        }
        else if (mentions.length) {
            target = mentions[0];
        }
        if (!target) {
            await session.send(this.styleText(`用法：${this.cmdPrefix('cmdKick', '[kick]')} qq号|@某人 原因（原因选填）`));
            return true;
        }
        const auth = await this.authorizeModerationAction('kick', session);
        if (!auth.ok)
            return this.denyAdmin(session, auth.message);
        const r = await this.kick(session, target, false, tokens.slice(consumed).join(' '));
        await session.send(this.styleText(r.message));
        this._logger.info(`[cmd:kick] target=${target} | ${this.sessionTag(session)}`);
        return true;
    }
    /** [memory] content / [memory] list / [memory] search keyword / [memory] delete keyword */
    async execMemory(session, rest) {
        if (!this.config.enableMemory) {
            await session.send(this.styleText('记忆库未启用。'));
            return true;
        }
        const sub = rest.trim();
        if (!sub) {
            await session.send(this.styleText(`用法：${this.cmdPrefix('cmdMemory', '[memory]')} content 保存｜${this.cmdPrefix('cmdMemory', '[memory]')} list 列出｜${this.cmdPrefix('cmdMemory', '[memory]')} search keyword 查询｜${this.cmdPrefix('cmdMemory', '[memory]')} delete keyword 删除｜${this.cmdPrefix('cmdMemory', '[memory]')} summarize 归纳｜${this.cmdPrefix('cmdMemory', '[memory]')} organize 整理`));
            return true;
        }
        const delMatch = sub.match(/^(?:delete|del)\s*([\s\S]*)$/i);
        if (delMatch) {
            const keyword = delMatch[1].trim();
            if (!keyword) {
                await session.send(this.styleText('请给出要删除的关键词。'));
                return true;
            }
            const mscope = this.memoryScopeOf(session);
            const results = await this.searchMemory(keyword, 8, mscope);
            if (!results.length) {
                await session.send(this.styleText(`删除失败，未找到包含「${keyword}」的记忆。`));
                return true;
            }
            const r = await this.deleteMemoryByKeyword(keyword, mscope);
            await session.send(this.styleText(r.ok ? `已删除 ${r.removed} 条记忆。` : `删除失败：${r.message}`));
            return true;
        }
        // 列出：[memory] list [页码] —— 每页 5 条，默认最新一页（从最近的往前翻）
        const listMatch = sub.match(/^(?:list|all)\s*(\d+)?\s*$/i);
        if (listMatch) {
            const mscope = this.memoryScopeOf(session);
            const blocks = this.extractMemoryBlocks(await this.readMemoryFile(mscope));
            if (!blocks.length) {
                await session.send(this.styleText('记忆库为空。'));
                return true;
            }
            const prefix = this.cmdPrefix('cmdMemory', '[memory]');
            const result = paginateMemoryList(blocks, listMatch[1], 5);
            const lines = [`记忆库共 ${blocks.length} 条，第 ${result.page}/${result.totalPages} 页：`];
            for (const item of result.items) {
                lines.push(`${item.seq}. ${item.text.replace(/\n+/g, ' ').trim()}`);
            }
            lines.push('');
            lines.push(
                result.totalPages > 1
                    ? `翻页：${prefix} list 1~${result.totalPages}`
                    : `翻页：暂时只有一页`,
            );
            await session.send(this.styleText(lines.join('\n')));
            return true;
        }
        // 查询：[memory] search 关键词 / [memory] query 关键词 / [memory] find 关键词
        const queryMatch = sub.match(/^(?:search|query|find)\s*[:：]?\s*([\s\S]*)$/i);
        if (queryMatch) {
            const keyword = queryMatch[1].trim();
            const mscope = this.memoryScopeOf(session);
            const results = await this.searchMemory(keyword, 8, mscope);
            if (!results.length) {
                await session.send(this.styleText(keyword ? `没有找到包含「${keyword}」的记忆。` : '记忆库为空或没有可显示的记录。'));
                return true;
            }
            const reply = results.map((b, i) => `${i + 1}. ${b.replace(/\n+/g, ' ').trim()}`).join('\n');
            await session.send(this.styleText(keyword ? `包含「${keyword}」的记忆：\n${reply}` : `最近的记忆：\n${reply}`));
            this._logger.info(`[cmd:memory] 查询 keyword=${keyword || '-'} 命中=${results.length} | ${this.sessionTag(session)}`);
            return true;
        }
        // 手动归纳：[memory] summarize / [memory] 归纳 / [memory] 总结
        const summarizeMatch = /^(?:summarize|summary|归纳|总结)\s*$/i.exec(sub);
        if (summarizeMatch) {
            const auth = await this.authorizeCommand('memory', session);
            if (!auth.ok)
                return this.denyAdmin(session, auth.userMessage || '只有主人或管理员可以触发记忆归纳。');
            await session.send(this.styleText('正在归纳，稍等…'));
            const r = await this.ai.learnNow(session);
            if (!r.ok) {
                const message = r.reason === 'empty'
                    ? '没有可归纳的消息。'
                    : r.reason === 'no-scope'
                        ? '当前会话无法确定记忆作用域。'
                        : '这次没有提炼出值得长期记住的内容。';
                await session.send(this.styleText(message));
                return true;
            }
            const body = r.text.length > 400 ? `${r.text.slice(0, 400)}…` : r.text;
            await session.send(this.styleText(`已归纳 ${r.entries} 条：\n${body}`));
            this._logger.info(`[cmd:memory] 手动归纳 entries=${r.entries} source=${r.reason} | ${this.sessionTag(session)}`);
            return true;
        }
        // 手动整理：[memory] organize / [memory] 整理
        const organizeMatch = /^(?:organize|tidy|整理)\s*$/i.exec(sub);
        if (organizeMatch) {
            const auth = await this.authorizeCommand('memory', session);
            if (!auth.ok)
                return this.denyAdmin(session, auth.userMessage || '只有主人或管理员可以触发记忆整理。');
            await session.send(this.styleText('正在整理，稍等…'));
            const r = await this.ai.organizeNow(session);
            if (!r.ok) {
                const message = r.reason === 'empty'
                    ? '记忆库里还没有自动归纳的内容。'
                    : '当前会话无法确定记忆作用域。';
                await session.send(this.styleText(message));
                return true;
            }
            if (!r.categories) {
                await session.send(this.styleText(`当前自动记忆已经足够精简（${r.after} 条），没有可合并的同类条目。`));
                return true;
            }
            await session.send(this.styleText(`已整理：合并 ${r.categories} 个分类，净减 ${r.removed} 条，现在 ${r.after} 条自动记忆。`));
            this._logger.info(`[cmd:memory] 手动整理 categories=${r.categories} removed=${r.removed} after=${r.after} | ${this.sessionTag(session)}`);
            return true;
        }
        // 保存
        try {
            const mscope = this.memoryScopeOf(session);
            await this.saveMemoryToFile(session.userId, sub, mscope);
            await session.send(this.styleText('已记住。'));
            this.logCommandResult('memory-save', { ok: true, message: 'memory saved' }, session, { content: sub });
        }
        catch (error) {
            await session.send(this.styleText(`记忆保存失败: ${String(error)}`));
        }
        return true;
    }
    /** [ban] qq号|@某人 [原因]（兼容旧的 [ban] add qq号） */
    async execBanAdd(session, rest, mentions = []) {
        if (!this.resolveBlacklistEnabled(session)) {
            await session.send(this.styleText('本群未启用黑名单系统。'));
            return true;
        }
        const auth = await this.authorizeModerationAction('ban', session);
        if (!auth.ok)
            return this.denyAdmin(session, auth.message);
        const tokens = rest.split(/\s+/).filter(Boolean);
        let qq = '';
        let reason = '';
        if (/^(?:add)$/i.test(tokens[0] || '')) {
            qq = tokens[1] || '';
            reason = tokens.slice(2).join(' ');
        }
        else if (tokens[0] && /^\d{5,12}$/.test(tokens[0])) {
            qq = tokens[0];
            reason = tokens.slice(1).join(' ');
        }
        else if (mentions.length) {
            qq = mentions[0];
            reason = tokens.join(' ');     // @ 已从 content 剥离，剩余全是原因
        }
        if (!/^\d{5,12}$/.test(qq)) {
            await session.send(this.styleText(`用法：${this.cmdPrefix('cmdBan', '[ban]')} qq号|@某人 原因（原因选填）`));
            return true;
        }
        const member = await this.fetchGroupMember(session, qq);
        if (!member) {
            await session.send(this.styleText('增加失败，未找到群内人员。'));
            return true;
        }
        const r = await this.addToBlacklist(session, member.qq, member.name);
        await session.send(this.styleText(r.ok
            ? `已将 ${member.qq}${member.name ? ' · ' + member.name : ''} 加入黑名单${reason ? `（原因：${reason}）` : ''}`
            : `增加失败：${r.message}`));
        this._logger.info(`[cmd:ban] qq=${member.qq} reason=${reason || '-'} ok=${r.ok} | ${this.sessionTag(session)}`);
        return true;
    }
    /** [unban] qq号|@某人 [原因] */
    async execUnban(session, rest, mentions = []) {
        if (!this.resolveBlacklistEnabled(session)) {
            await session.send(this.styleText('本群未启用黑名单系统。'));
            return true;
        }
        const auth = await this.authorizeModerationAction('unban', session);
        if (!auth.ok)
            return this.denyAdmin(session, auth.message);
        const tokens = rest.split(/\s+/).filter(Boolean);
        let qq = '';
        let reason = '';
        if (tokens[0] && /^\d{5,12}$/.test(tokens[0])) {
            qq = tokens[0];
            reason = tokens.slice(1).join(' ');
        }
        else if (mentions.length) {
            qq = mentions[0];
            reason = tokens.join(' ');
        }
        if (!/^\d{5,12}$/.test(qq)) {
            await session.send(this.styleText(`用法：${this.cmdPrefix('cmdUnban', '[unban]')} qq号|@某人 原因（原因选填）`));
            return true;
        }
        const r = await this.removeFromBlacklist(session, qq);
        await session.send(this.styleText(r.ok && reason ? `${r.message}（原因：${reason}）` : r.message));
        this._logger.info(`[cmd:unban] qq=${qq} reason=${reason || '-'} ok=${r.ok} | ${this.sessionTag(session)}`);
        return true;
    }
    /** [banlist] */
    async execBanList(session) {
        if (!this.resolveBlacklistEnabled(session)) {
            await session.send(this.styleText('本群未启用黑名单系统。'));
            return;
        }
        const auth = await this.authorizeCommand('banlist', session);
        if (!auth.ok) {
            await session.send(this.styleText(auth.userMessage || '你没有权限执行该操作。'));
            return;
        }
        const list = await this.getBlacklist(session);
        if (!list.length) {
            await session.send(this.styleText('本群黑名单为空。'));
            return;
        }
        const lines = list.map((e, i) => `${i + 1}. ${e.qq}${e.name ? ' · ' + e.name : ''}${e.at ? `（${e.at}）` : ''}`);
        await session.send(this.styleText(`本群黑名单共 ${list.length} 人：\n${lines.join('\n')}`));
    }
    /**
     * 黑名单指令（旧式 [ban] list / add / delete 兼容入口）。
     */
    async handleBanCommand(session) {
        const prefix = String(this.config.banCommand || '[ban]').trim();
        if (!prefix)
            return false;
        const raw = (session.content || '').replace(/<at\b[^>]*\/?>/gi, ' ').trim();
        if (!raw.startsWith(prefix))
            return false;

        const rest = raw.slice(prefix.length).trim();
        const parts = rest.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || '').toLowerCase();
        const arg = parts[1] || '';

        // 是否启用（单群设置优先，未设置跟随全局）
        if (!this.resolveBlacklistEnabled(session)) {
            await session.send(this.styleText('本群未启用黑名单系统。'));
            return true;
        }

        const isAdmin = await this.canUseAdminCommand(session).then((r) => r && r.ok).catch(() => false);

        if (sub === 'list') {
            const list = await this.getBlacklist(session);
            if (!list.length) {
                await session.send(this.styleText('本群黑名单为空。'));
                return true;
            }
            const lines = list.map((e, i) => `${i + 1}. ${e.qq}${e.name ? ' · ' + e.name : ''}${e.at ? `（${e.at}）` : ''}`);
            await session.send(this.styleText(`本群黑名单共 ${list.length} 人：\n${lines.join('\n')}`));
            return true;
        }

        if (sub === 'add') {
            if (!isAdmin) {
                await session.send(this.styleText('你没有权限操作黑名单。'));
                return true;
            }
            if (!/^\d{5,12}$/.test(arg)) {
                await session.send(this.styleText(`用法：${prefix} add QQ号`));
                return true;
            }
            // 必须是群内人员
            const member = await this.fetchGroupMember(session, arg);
            if (!member) {
                await session.send(this.styleText('增加失败，未找到群内人员。'));
                return true;
            }
            const r = await this.addToBlacklist(session, member.qq, member.name);
            await session.send(this.styleText(r.ok ? `已将 ${member.qq} 加入黑名单` : `增加失败：${r.message}`));
            this._logger.info(`[ban] add qq=${member.qq} ok=${r.ok} | ${this.sessionTag(session)}`);
            return true;
        }

        if (sub === 'delete' || sub === 'del') {
            if (!isAdmin) {
                await session.send(this.styleText('你没有权限操作黑名单。'));
                return true;
            }
            if (!/^\d{5,12}$/.test(arg)) {
                await session.send(this.styleText(`用法：${prefix} delete QQ号`));
                return true;
            }
            const r = await this.removeFromBlacklist(session, arg);
            await session.send(this.styleText(r.message));
            this._logger.info(`[ban] delete qq=${arg} ok=${r.ok} | ${this.sessionTag(session)}`);
            return true;
        }

        await session.send(this.styleText(`用法：${prefix} list | ${prefix} add QQ号 | ${prefix} delete QQ号`));
        return true;
    }
    async handleGroupModeration(session) {
        if (!this.isPlatformAllowed(session.platform))
            return;
        if (session.guildId)
            this.touchIdleTopic(session);
        // AI 上下文先记录：被管控/被指令拦截的消息也要进上下文（指令类由引擎自行忽略）
        try {
            await this.ai.record(session);
        }
        catch (error) {
            this._logger.warn(`[ai] record failed: ${String(error)}`);
        }
        // 注：旧的 [记忆] 文本入口已停用，记忆功能统一由 routeBracketCommand 处理，只认 [memory]
        // 统一方括号指令路由（[mute]/[unmute]/[kick]/[memory]/[ban]/[unban]/[banlist]/[custom]/[bot]）
        if (await this.routeBracketCommand(session))
            return;
        // 兼容旧入口
        if (await this.handleBanCommand(session))
            return;
        // 自定义命令优先于违禁词管控与 AI：命中后直接结束本轮处理
        if (await this.handleCustomCommand(session))
            return;
        if (!session.guildId)
            return;
        if (session.userId && session.bot?.selfId && session.userId === session.bot.selfId)
            return;
        if (await this.handleJoinRequestReviewMessage(session))
            return;
        if (await this.handleKickApprovalMessage(session))
            return;
        if (await this.handleUndoDecisionMessage(session))
            return;
        if (await this.handleRecallDecisionMessage(session))
            return;
        if (session.platform === 'onebot') {
            const policy = this.resolveModerationPolicy(session);
            const violation = await this.detectViolation(session, policy);
            if (violation) {
                const snippet = String(this.extractTextForFilter(session) || `[${violation.type}]`).slice(0, 160);
                let deleted = false;
                if (policy.autoDeleteViolation) {
                    deleted = await this.deleteMessage(session, policy);
                }
                const scoreInfo = violation.assessment
                    ? ` score=${violation.assessment.total} hits=${violation.assessment.evaluations.map((item) => `${item.keyword}:${item.gained}${item.exact ? '' : '/fuzzy'}`).join(',')}`
                    : '';
                this._logger.warn(`[moderation] type=${violation.type} detail="${violation.detail}"${scoreInfo} deleted=${deleted} dryRun=${policy.dryRun} | ${this.sessionTag(session)}`);
                if (policy.sendViolationNotice && !policy.dryRun) {
                    const notice = violation.type === 'banned-word'
                        ? `检测到违禁内容（评分 ${violation.assessment?.total ?? '-'}），消息已处理。`
                        : violation.type === 'card'
                            ? '卡片消息不被允许，消息已处理。'
                            : '合并转发消息不被允许，消息已处理。';
                    try {
                        await session.send(this.styleText(notice));
                    }
                    catch {
                        // ignore notice failures
                    }
                }
                let finalAction = deleted ? 'delete' : 'warn';
                let durationMin = 0;
                // 自动管控：累计违规达到阈值后自动禁言/自动踢人
                if ((policy.enableAutoMute || policy.enableAutoKick) && !policy.dryRun) {
                    try {
                        const punish = await this.autoModerationPunish(session, policy);
                        if (punish) {
                            this._logger.info(`[auto-moderation] action=${punish.action} ok=${punish.ok} count=${punish.count} | ${this.sessionTag(session)}`);
                            if (punish.action === 'mute') {
                                finalAction = 'mute';
                                durationMin = Number(policy.autoMuteMinutes || 10);
                            }
                            else if (punish.action === 'kick') {
                                finalAction = 'kick';
                            }
                            if (punish.action !== 'none') {
                                if (policy.sendViolationNotice) {
                                    try {
                                        await session.send(this.styleText(punish.message));
                                    }
                                    catch {
                                        // ignore notice failures
                                    }
                                }
                                else if (!punish.ok) {
                                    this._logger.warn(`[auto-moderation] ${punish.message} | ${this.sessionTag(session)}`);
                                }
                            }
                        }
                    }
                    catch (error) {
                        this._logger.warn(`[auto-moderation] failed: ${String(error)} | ${this.sessionTag(session)}`);
                    }
                }
                // 规则已处理的消息不二次送 AI，但统一记录进监控表
                this.emitModerationAction({
                    actionId: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                    source: 'rule',
                    groupId: String(session.guildId || ''),
                    userId: String(session.userId || ''),
                    userName: String(session.author?.nick || session.author?.name || session.username || session.userId || ''),
                    messageId: String(session.messageId || ''),
                    snippet,
                    action: finalAction,
                    deleted,
                    durationMin,
                    reason: String(violation.detail || violation.type),
                    status: policy.dryRun ? 'dry_run' : 'executed',
                    dryRun: Boolean(policy.dryRun),
                });
                return;
            }
            // 规则粗筛未命中时，若该群开启 AI 自动管控，则送 AI 补漏谐音/变体/语义违规
            if (policy.aiModerationEnabled) {
                try {
                    const handledByAi = await this.handleAiModeration(session, policy);
                    if (handledByAi)
                        return;
                }
                catch (error) {
                    this._logger.warn(`[ai-moderation] failed: ${String(error)} | ${this.sessionTag(session)}`);
                }
            }
        }
        try {
            await this.handleRepeater(session);
        }
        catch (error) {
            this._logger.warn(`[repeater] failed: ${String(error)} | ${this.sessionTag(session)}`);
        }
        if (await this.handleReminderRequest(session))
            return;
        await this.ai.handle(session);
    }
    /**
     * 为所有群聊对话提供只读查询工具（find_group_member / query_group_info）
     * 以及受「娱乐设置」开关控制的互动娱乐工具（react_message / poke_member / send_like）。
     */
    async buildChatCommonTools(session, record) {
        if (!session?.guildId || session.platform !== 'onebot')
            return { tools: [], readToolsEnabled: false, funToolsEnabled: false };
        const groupId = String(session.guildId);
        const readTools = createQqReadTools({ session, groupId });
        const funOn = this.isFunInteractionEnabled();
        const funCooldownMs = Math.max(0, Number(this.config?.funInteractionCooldownSeconds ?? 15) * 1000);
        const defaultMessageId = String(record?.quote?.id || session?.quote?.id || record?.id || session?.messageId || '');
        const funTools = funOn
            ? createQqFunTools({
                session,
                groupId,
                enableFunInteraction: true,
                funCooldownMs,
                cooldown: this.getFunCooldown(),
                defaultMessageId,
            })
            : [];
        return {
            tools: [...readTools, ...funTools],
            readToolsEnabled: readTools.length > 0,
            funToolsEnabled: funTools.length > 0,
        };
    }
    /**
     * 为群主 / 管理员 / 插件主人的群聊对话提供受控群管工具。
     * 普通成员对话绝不挂载，防止提示词注入越权。
     */
    async buildChatAdminTools(session) {
        if (!session?.guildId || session.platform !== 'onebot')
            return [];
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized)
            return [];
        const policy = this.resolveModerationPolicy(session);
        const maxMute = Math.max(1, Math.min(43200, Number(policy.aiModerationMaxMuteMinutes ?? 60)));
        const dryRun = Boolean(policy.dryRun);
        const groupId = String(session.guildId);
        return [
            {
                name: 'mute_member',
                description: `禁言群内指定成员（时长 1~${maxMute} 分钟）。仅在群主/管理员明确要求禁言时调用。`,
                parameters: {
                    type: 'object',
                    properties: {
                        target_qq: { type: 'string', description: '目标成员 QQ 号（从上下文 #QQ号 读取，不要编造）' },
                        minutes: { type: 'integer', description: `禁言分钟数（1~${maxMute}）` },
                        reason: { type: 'string', description: '禁言原因' },
                    },
                    required: ['target_qq', 'minutes'],
                },
                execute: async (args) => {
                    const target = String(args?.target_qq || '').replace(/\D/g, '');
                    const mins = Math.max(1, Math.min(maxMute, Math.round(Number(args?.minutes || 10))));
                    const reason = String(args?.reason || '管理员指令禁言').slice(0, 200);
                    if (!target)
                        return JSON.stringify({ ok: false, error: '缺少有效的 target_qq' });
                    const res = await this.mute(session, target, mins, reason);
                    this.emitModerationAction({
                        actionId: `chat-mute-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                        source: 'ai',
                        groupId,
                        userId: target,
                        userName: target,
                        messageId: String(session.messageId || ''),
                        snippet: String(session.content || '').slice(0, 160),
                        action: 'mute',
                        deleted: false,
                        durationMin: mins,
                        reason,
                        status: dryRun ? 'dry_run' : (res.ok ? 'executed' : 'failed'),
                        approverId: String(session.userId || ''),
                        dryRun,
                    });
                    return JSON.stringify({ ok: res.ok, message: res.message, dryRun });
                },
            },
            {
                name: 'unmute_member',
                description: '解除群内指定成员的禁言。',
                parameters: {
                    type: 'object',
                    properties: {
                        target_qq: { type: 'string', description: '目标成员 QQ 号' },
                        reason: { type: 'string', description: '解禁原因' },
                    },
                    required: ['target_qq'],
                },
                execute: async (args) => {
                    const target = String(args?.target_qq || '').replace(/\D/g, '');
                    const reason = String(args?.reason || '管理员指令解禁').slice(0, 200);
                    if (!target)
                        return JSON.stringify({ ok: false, error: '缺少有效的 target_qq' });
                    const res = await this.unmute(session, target, reason);
                    return JSON.stringify({ ok: res.ok, message: res.message, dryRun });
                },
            },
            {
                name: 'delete_message',
                description: '撤回群内指定 message_id 的消息（从上下文 [id=...] 读取）。',
                parameters: {
                    type: 'object',
                    properties: {
                        message_id: { type: 'string', description: '要撤回的消息 ID' },
                        reason: { type: 'string', description: '撤回原因' },
                    },
                    required: ['message_id'],
                },
                execute: async (args) => {
                    const msgId = String(args?.message_id || '').trim();
                    const reason = String(args?.reason || '管理员指令撤回').slice(0, 200);
                    if (!msgId)
                        return JSON.stringify({ ok: false, error: '缺少 message_id' });
                    const actionSession = {
                        bot: session.bot,
                        platform: session.platform,
                        guildId: session.guildId,
                        channelId: session.channelId || session.guildId,
                        userId: session.userId,
                        messageId: msgId,
                    };
                    const deleted = await this.deleteMessage(actionSession, policy);
                    this.emitModerationAction({
                        actionId: `chat-del-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                        source: 'ai',
                        groupId,
                        userId: String(session.userId || ''),
                        userName: String(session.userId || ''),
                        messageId: msgId,
                        snippet: '',
                        action: 'delete',
                        deleted,
                        durationMin: 0,
                        reason,
                        status: dryRun ? 'dry_run' : (deleted ? 'executed' : 'failed'),
                        approverId: String(session.userId || ''),
                        dryRun,
                    });
                    return JSON.stringify({ ok: dryRun ? true : deleted, dryRun, message: dryRun ? '演练模式：已模拟撤回' : (deleted ? '已撤回消息' : '撤回失败') });
                },
            },
            {
                name: 'propose_kick',
                description: '发起踢人审批单（不会立即踢人，生成短单号供群主/管理员/主人二次确认）。',
                parameters: {
                    type: 'object',
                    properties: {
                        target_qq: { type: 'string', description: '目标成员 QQ 号' },
                        reason: { type: 'string', description: '踢人原因' },
                    },
                    required: ['target_qq', 'reason'],
                },
                execute: async (args) => {
                    const target = String(args?.target_qq || '').replace(/\D/g, '');
                    const reason = String(args?.reason || '管理员发起踢人审批').slice(0, 200);
                    if (!target)
                        return JSON.stringify({ ok: false, error: '缺少有效的 target_qq' });
                    const actionId = `chat-kick-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
                    if (dryRun) {
                        this.emitModerationAction({
                            actionId,
                            source: 'ai',
                            groupId,
                            userId: target,
                            userName: target,
                            messageId: String(session.messageId || ''),
                            snippet: String(session.content || '').slice(0, 160),
                            action: 'propose_kick',
                            deleted: false,
                            durationMin: 0,
                            reason,
                            status: 'dry_run',
                            dryRun: true,
                        });
                        return JSON.stringify({ ok: true, dryRun: true, message: '演练模式：已模拟发起踢人审批单' });
                    }
                    const ticket = this.kickApprovals.create({
                        actionId,
                        groupId,
                        targetUserId: target,
                        targetName: target,
                        messageId: String(session.messageId || ''),
                        snippet: String(session.content || '').slice(0, 160),
                        reason,
                        severity: 'high',
                        ttlMinutes: Number(this.config.aiModerationApprovalTtlMinutes ?? 10),
                    });
                    this.emitModerationAction({
                        actionId,
                        ticketId: ticket.id,
                        source: 'ai',
                        groupId,
                        userId: target,
                        userName: target,
                        messageId: String(session.messageId || ''),
                        snippet: String(session.content || '').slice(0, 160),
                        action: 'propose_kick',
                        deleted: false,
                        durationMin: 0,
                        reason,
                        status: 'pending_approval',
                        dryRun: false,
                    });
                    return JSON.stringify({
                        ok: true,
                        ticket_id: ticket.id,
                        message: `已创建踢人审批单 #${ticket.id}（目标 ${target}），请发送 [approve] #${ticket.id} 确认执行或 [reject] #${ticket.id} 取消。`,
                    });
                },
            },
            ...createQqAdminExtraTools({ session, groupId, isAdmin: true, dryRun }),
        ];
    }
    /** 清理过期踢人审批单并上报监控 */
    flushExpiredKickApprovals() {
        const expired = this.kickApprovals.pruneExpired();
        for (const ticket of expired) {
            this.emitModerationApproval({
                actionId: ticket.actionId,
                ticketId: ticket.id,
                groupId: ticket.groupId,
                userId: ticket.targetUserId,
                status: 'expired',
                approverId: '',
            });
        }
    }
    /** 处理管理员/群主/插件主人的踢人审批（支持 `[approve]/[reject] #K101` 或引用审批消息回复“同意/拒绝”）。 */
    async handleKickApprovalMessage(session) {
        if (!session?.guildId)
            return false;
        this.flushExpiredKickApprovals();
        const raw = String(session.content || '').trim();
        if (!raw)
            return false;
        const groupId = String(session.guildId);
        let decision = null;
        let ticket = null;
        const cmd = parseApprovalCommand(raw);
        if (cmd) {
            decision = cmd.decision;
            ticket = this.kickApprovals.findPending(groupId, cmd.code);
            if (!ticket) {
                const isAdmin = await this.shouldExemptViolationPunish(session);
                if (isAdmin) {
                    await session.send(this.styleText(cmd.code ? `未找到待审批踢人单 #${cmd.code}（可能已处理或已过期）。` : '当前群没有待审批的踢人申请。'));
                }
                return true;
            }
        }
        else if (session.quote?.id) {
            const replyDecision = parseApprovalReplyText(raw);
            if (!replyDecision)
                return false;
            ticket = this.kickApprovals.findPendingByNotice(groupId, String(session.quote.id));
            if (!ticket)
                return false;
            decision = replyDecision;
        }
        else {
            return false;
        }
        // 仅群主、群管理员、插件主人（allowedUserIds）允许审批
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized) {
            await session.send(this.styleText('只有群主、管理员或插件主人可以审批踢人申请。'));
            return true;
        }
        const approverId = String(session.userId || '');
        const resolved = this.kickApprovals.resolve(groupId, ticket.id, decision, approverId);
        if (!resolved.ok || !resolved.ticket) {
            await session.send(this.styleText(resolved.error || '审批处理失败。'));
            return true;
        }
        const targetTicket = resolved.ticket;
        if (decision === 'reject') {
            this.emitModerationApproval({
                actionId: targetTicket.actionId,
                ticketId: targetTicket.id,
                groupId,
                userId: targetTicket.targetUserId,
                status: 'rejected',
                approverId,
            });
            await session.send(this.styleText(`已驳回踢人申请 #${targetTicket.id}（目标：${targetTicket.targetName}）。`));
            return true;
        }
        // 审批通过：执行踢人（尊重分群/全局 dryRun）
        const kickRes = await this.kick(session, targetTicket.targetUserId, `[AI管控审批#${targetTicket.id}] ${targetTicket.reason}`, false);
        const finalStatus = kickRes.ok ? 'approved' : 'failed';
        this.emitModerationApproval({
            actionId: targetTicket.actionId,
            ticketId: targetTicket.id,
            groupId,
            userId: targetTicket.targetUserId,
            status: finalStatus,
            approverId,
            note: kickRes.message,
        });
        await session.send(this.styleText(kickRes.ok
            ? `审批通过 #${targetTicket.id}：${kickRes.message}`
            : `审批通过 #${targetTicket.id}，但执行失败：${kickRes.message}`));
        return true;
    }
    /** 群内管理员一键撤销历史决策：`[undo] #D261211-XXXXXX [理由]`（省略编号则撤销本群最近一条）。 */
    async handleUndoDecisionMessage(session) {
        if (!session?.guildId)
            return false;
        const raw = String(session.content || '').trim();
        const parsed = parseUndoCommand(raw);
        if (!parsed)
            return false;
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized) {
            await session.send(this.styleText('只有群主、管理员或插件主人可以撤销管控决策。'));
            return true;
        }
        const res = await this.rollbackDecision(parsed.decisionId, {
            groupId: String(session.guildId),
            operatorId: String(session.userId || ''),
            operatorName: String(session.author?.nick || session.author?.name || session.username || session.userId || ''),
            reason: parsed.reason,
            session,
        });
        await session.send(this.styleText(res.message || (res.ok ? '已撤销。' : '撤销失败。')));
        return true;
    }
    /** 群内管理员手动撤回：引用目标消息回复 `[recall] [理由]`，撤回后记为人工漏放样本（source=human, upheld）。 */
    async handleRecallDecisionMessage(session) {
        if (!session?.guildId)
            return false;
        const raw = String(session.content || '').trim();
        const parsed = parseRecallCommand(raw);
        if (!parsed)
            return false;
        const authorized = await this.shouldExemptViolationPunish(session);
        if (!authorized) {
            await session.send(this.styleText('只有群主、管理员或插件主人可以使用撤回指令。'));
            return true;
        }
        const targetMsgId = parsed.messageId || String(session.quote?.id || '').trim();
        if (!targetMsgId) {
            await session.send(this.styleText('请引用要撤回的消息后发送 [recall]，或指定消息 ID： [recall] <消息ID>'));
            return true;
        }
        const groupId = String(session.guildId);
        const res = await this.recallMessageById(groupId, targetMsgId, {
            session,
            operatorId: String(session.userId || ''),
            operatorName: String(session.author?.nick || session.author?.name || session.username || session.userId || ''),
            targetUserId: String(session.quote?.user?.id || session.quote?.member?.user?.id || ''),
            targetUserName: String(session.quote?.user?.nick || session.quote?.user?.name || session.quote?.member?.nick || ''),
            snippet: String(session.quote?.content || '').slice(0, 160),
            reason: parsed.reason || '管理员手动撤回（AI 漏放补录）',
        });
        await session.send(this.styleText(res.message));
        return true;
    }
    /** 受控撤回指定消息（群内 `[recall]` 与 WebUI 一键撤回共用）。 */
    async recallMessageById(groupId, messageId, options = {}) {
        const gid = String(groupId || '').trim();
        const mid = String(messageId || '').trim();
        if (!gid || !mid)
            return { ok: false, message: '缺少群号或消息 ID。' };
        const bot = options.session?.bot
            || (Array.isArray(this.ctx?.bots) ? this.ctx.bots.find((b) => b?.status === 1 || b?.online) || this.ctx.bots[0] : null);
        if (!bot)
            return { ok: false, message: '当前没有在线 Bot 实例，无法执行撤回。' };
        const actionSession = options.session || { bot, guildId: gid, channelId: gid, platform: bot.platform || 'onebot' };
        const delRes = await execDeleteMessage(actionSession, gid, mid);
        if (!delRes.ok) {
            return { ok: false, message: `撤回失败：${delRes.error || '协议端未返回成功'}` };
        }
        const store = this.getAgentStore();
        if (options.decisionId && store?.addOutcome) {
            store.addOutcome(String(options.decisionId), {
                type: 'upheld',
                operatorId: String(options.operatorId || 'webui'),
                operatorName: String(options.operatorName || ''),
                reason: String(options.reason || '手动补撤回原消息'),
                meta: { recalledMessageId: mid },
                updateStatus: 'upheld',
            });
            return { ok: true, message: `已撤回消息（#${mid}），并已关联到决策 #${options.decisionId}。` };
        }
        // 群内直接 [recall]：作为人工漏放正样本记录进决策闭环，反哺后续风险画像
        const decisionId = this.makeDecisionId();
        if (store?.recordDecision) {
            store.recordDecision({
                decisionId,
                groupId: gid,
                userId: String(options.targetUserId || ''),
                userName: String(options.targetUserName || ''),
                messageId: mid,
                source: 'human',
                action: 'delete',
                severity: 'medium',
                deleted: true,
                dryRun: false,
                reason: String(options.reason || '管理员手动撤回（AI 漏放补录）'),
                snippet: String(options.snippet || ''),
                status: 'upheld',
            });
        }
        this._logger.info(`[agent-recall] id=${decisionId} group=${gid} msg=${mid} by=${options.operatorId || 'webui'}`);
        try { this.events?.emit?.('agent.updated', { kind: 'recall', decisionId, groupId: gid }); } catch { /* ignore */ }
        return { ok: true, decisionId, message: `已撤回消息（#${mid}），已记入人工复盘样本 #${decisionId}。` };
    }
    /** 执行受控决策回滚（群内 `[undo]` 与 WebUI 一键撤销共用），写入 outcomes(revoked) 并触发异步误判反思。 */
    async rollbackDecision(decisionId, options = {}) {
        const db = this.getQqgmDb();
        const store = this.getAgentStore();
        if (!store) {
            return { ok: false, message: '决策存储未就绪，无法查询或回滚历史决策。' };
        }
        let target = decisionId ? store.getDecision(String(decisionId)) : null;
        if (!target && !decisionId && options.groupId) {
            const list = store.listDecisions({ groupId: String(options.groupId), limit: 10 });
            target = list.find((item) => item.status !== 'revoked') || null;
        }
        if (!target) {
            return { ok: false, message: decisionId ? `未找到决策 #${String(decisionId).replace(/^#/, '')}。` : '当前群暂无可撤销的历史决策。' };
        }
        const plan = planRollbackActions(target);
        if (plan.alreadyRevoked) {
            return { ok: false, decision: target, message: `决策 #${target.decision_id} 已被撤销过。` };
        }
        const actions = [];
        const bot = options.session?.bot
            || (Array.isArray(this.ctx?.bots) ? this.ctx.bots.find((b) => b?.status === 1 || b?.online) || this.ctx.bots[0] : null);
        if (plan.unmuteUser && bot && target.group_id && target.user_id) {
            try {
                const actionSession = options.session || { bot, guildId: String(target.group_id), channelId: String(target.group_id), platform: bot.platform || 'onebot' };
                const unmuteRes = await execGuildMute(actionSession, String(target.group_id), String(target.user_id), 0, `[撤销决策#${target.decision_id}]`);
                actions.push(unmuteRes.ok ? `已解除禁言(${target.user_id})` : `解禁失败(${unmuteRes.error || 'unknown'})`);
            }
            catch (err) {
                actions.push(`解禁异常(${String(err?.message || err)})`);
            }
        }
        if (plan.removeBlacklist && target.group_id && target.user_id) {
            try {
                const removed = db?.removeBlacklist ? db.removeBlacklist({ kind: 'group', id: String(target.group_id) }, String(target.user_id)) : false;
                actions.push(removed ? `已移出黑名单(${target.user_id})` : '黑名单中无此成员');
            }
            catch { /* ignore */ }
        }
        if (plan.cancelKickTicket && target.ticket_id) {
            try {
                this.kickApprovals.resolve(String(target.group_id), String(target.ticket_id), 'reject', String(options.operatorId || 'webui'));
                actions.push(`已取消踢人审批单 #${target.ticket_id}`);
            }
            catch { /* ignore */ }
        }
        if (plan.irreversibleDeleteNote) {
            actions.push('撤回消息在 QQ 协议中不可逆，已记录为误伤');
        }
        const reason = String(options.reason || '').trim() || '管理员撤销决策';
        const updated = store.addOutcome(target.decision_id, {
            type: 'revoked',
            operatorId: String(options.operatorId || 'webui'),
            operatorName: String(options.operatorName || ''),
            reason,
            meta: { rollbackActions: actions },
            updateStatus: 'revoked',
        });
        this._logger.info(`[agent-rollback] decision=${target.decision_id} group=${target.group_id} user=${target.user_id} actions="${actions.join('；')}" reason="${reason}"`);
        try { this.events?.emit?.('agent.updated', { kind: 'rollback', decisionId: target.decision_id, groupId: target.group_id }); } catch { /* ignore */ }
        this.scheduleRevocationReflection(updated || target, reason);
        const detail = actions.length ? `（${actions.join('；')}）` : '';
        return {
            ok: true,
            decision: updated || target,
            actions,
            message: `已撤销决策 #${target.decision_id}${detail}，结果已记入管控闭环。`,
        };
    }
    /** 异步误判反思：不阻塞主流程，受每群每小时限流保护，沉淀的经验可随时软失效。 */
    scheduleRevocationReflection(decision, revokeReason) {
        if (!decision || !this.ai || !this.config.aiApiKey || !this.config.aiModel)
            return;
        if (decision.source !== 'ai')
            return;
        const groupId = String(decision.group_id || '');
        if (!groupId || !this.reflectionLimiter.allow(groupId))
            return;
        Promise.resolve().then(async () => {
            const res = await reflectOnRevokedDecision(
                (req) => this.ai.callModelForSubmodule(req, {
                    kind: 'reflection',
                    groupId,
                    traceId: `refl-${decision.decision_id}`,
                    trigger: 'revoked-decision',
                }),
                {
                    decisionId: decision.decision_id,
                    groupId,
                    userName: decision.user_name || decision.user_id || '',
                    action: decision.action || '',
                    snippet: decision.snippet || '',
                    originalReason: decision.reason || '',
                    revokeReason: revokeReason || '',
                    model: String(this.config.aiModerationModel || '').trim() || this.config.aiModel,
                },
            );
            if (!res.ok || !res.shouldRemember || !res.note)
                return;
            const db = this.getQqgmDb();
            const store = this.getAgentStore();
            if (db?.memory?.add) {
                db.memory.add(
                    { kind: 'group', id: groupId },
                    {
                        category: res.category || '防误伤经验',
                        label: `Agent反思 · #${decision.decision_id}`,
                        content: res.note,
                        source: 'reflection',
                    },
                );
            }
            else if (store?.addReflection) {
                store.addReflection({
                    groupId,
                    category: res.category || '防误伤经验',
                    label: `Agent反思 · #${decision.decision_id}`,
                    content: res.note,
                    trigger: 'revoked-decision',
                });
            }
            if (store?.addOutcome) {
                store.addOutcome(decision.decision_id, {
                    type: 'reflected',
                    operatorId: 'agent',
                    operatorName: 'reflection',
                    reason: res.note,
                    meta: { category: res.category },
                    updateStatus: null,
                });
            }
            this._logger.info(`[agent-reflection] decision=${decision.decision_id} group=${groupId} category=${res.category} note="${res.note}"`);
            try { this.events?.emit?.('agent.updated', { kind: 'reflection', decisionId: decision.decision_id, groupId }); } catch { /* ignore */ }
        }).catch((err) => {
            this._logger.warn(`[agent-reflection] 异步反思失败: ${String(err)}`);
        });
    }
    /**
     * 按需收集本群命中当前待审文本的「误判反思 / 群内黑话」记忆（未命中返回 []，常态 +0 token）。
     */
    async collectModerationContextNotes(groupId, text) {
        const gid = String(groupId || '').trim();
        const query = String(text || '').trim();
        if (!gid || !query)
            return [];
        const candidates = [];
        try {
            const db = this.getQqgmDb();
            if (db?.memory) {
                if (typeof db.memory.listReflections === 'function') {
                    const refls = db.memory.listReflections({ groupId: gid, includeInactive: false, limit: 30 }) || [];
                    for (const r of refls) {
                        if (r && r.active !== false && r.content) {
                            candidates.push({ category: r.category, label: r.label, content: r.content, source: 'reflection' });
                        }
                    }
                }
                if (typeof db.memory.searchHybrid === 'function') {
                    const hits = db.memory.searchHybrid({ kind: 'group', id: gid }, query, { limit: 6, includeGlobal: true }) || [];
                    for (const h of hits) {
                        if (h && h.content) {
                            candidates.push({ category: h.category, label: h.label, content: h.content, source: h.source });
                        }
                    }
                }
            }
            const store = this.getAgentStore();
            if (store?.listReflections) {
                const refls = store.listReflections({ groupId: gid, includeInactive: false, limit: 30 }) || [];
                for (const r of refls) {
                    if (r && r.active !== false && r.content) {
                        candidates.push({ category: r.category, label: r.label, content: r.content, source: 'reflection' });
                    }
                }
            }
            if (!candidates.length && typeof this.readMemoryFile === 'function') {
                const raw = await this.readMemoryFile({ kind: 'group', id: gid }).catch(() => '');
                for (const blk of splitMemoryBlocks(String(raw || ''))) {
                    const body = memoryBlockBody(blk.text);
                    const cat = memoryBlockCategory(blk.text);
                    if (body) {
                        candidates.push({
                            category: cat,
                            label: blk.header || '',
                            content: body,
                            source: /反思|误判|纠错/.test(blk.text) ? 'reflection' : 'md',
                        });
                    }
                }
            }
        }
        catch (err) {
            this._logger?.warn?.(`[ai-moderation] 按需读取黑话/反思记忆失败: ${String(err)}`);
        }
        return matchModerationContextNotes(query, candidates, { maxItems: 2, maxTotalChars: 120 });
    }
    flushGroupModerationBatch(groupId) {
        const gid = String(groupId || '');
        const existingTimer = this.aiModerationGroupTimers.get(gid);
        if (existingTimer) {
            clearTimeout(existingTimer);
            this.aiModerationGroupTimers.delete(gid);
        }
        const items = this.aiModerationGroupPending.get(gid) || [];
        this.aiModerationGroupPending.delete(gid);
        if (!items.length)
            return Promise.resolve(false);
        if (items.length === 1) {
            return this.handleAiModeration(items[0].session, items[0].policy, { skipGroupBatch: true }).catch((err) => {
                this._logger.warn(`[ai-moderation] 单条微攒批送审失败: ${String(err)}`);
                return false;
            });
        }
        const last = items[items.length - 1];
        return this.handleAiModeration(last.session, last.policy, { groupBatchedItems: items, skipGroupBatch: true }).catch((err) => {
            this._logger.warn(`[ai-moderation] 按群微攒批送审失败: ${String(err)}`);
            return false;
        });
    }
    /** 规则粗筛未命中时的 AI 语义/谐音补漏管控。返回 true 表示已处置，不再走复读/闲聊。 */
    async handleAiModeration(session, policy, extra = {}) {
        if (!session?.guildId || !session?.userId)
            return false;
        if (!this.config.aiApiKey || !this.config.aiModel)
            return false;
        // 按群日预算硬上限检查：超额时自动降级为纯本地规则，跳过 AI 审核调用
        const groupRule = this.findGroupRule?.(session.guildId);
        const dailyLimit = Number(groupRule?.aiDailyGroupTokenLimit ?? this.config.aiDailyGroupTokenLimit ?? 0);
        if (dailyLimit > 0 && this.ai?.budgetGuard) {
            const budget = this.ai.budgetGuard.check(String(session.guildId), dailyLimit);
            if (budget.degraded) {
                if (this.ai.budgetGuard.shouldLogDegraded(String(session.guildId))) {
                    this._logger.warn(`[agent-budget] degraded guild=${session.guildId} used=${budget.usedTokens}/${budget.limitTokens}（AI 审核自动降级为纯本地规则）`);
                }
                return false;
            }
        }
        const groupBatchedItems = Array.isArray(extra.groupBatchedItems) && extra.groupBatchedItems.length > 1
            ? extra.groupBatchedItems
            : null;
        // 权限免疫铁律：Bot 自身、插件主人、群主、管理员绝对免疫
        if (!groupBatchedItems && await this.shouldExemptViolationPunish(session))
            return false;
        const batchedItems = Array.isArray(extra.batchedItems) ? extra.batchedItems : null;
        const text = groupBatchedItems
            ? groupBatchedItems.map((it) => it.text).join('\n')
            : batchedItems
                ? batchedItems.map((it, idx) => `[${idx + 1}] ${it.text}`).join('\n')
                : String(this.extractTextForFilter(session) || '').trim();
        if (!text)
            return false;
        // 计算规则低分疑似 / 白名单豁免提示
        const strongEval = this.evaluateBannedWords(text, { bannedWords: policy?.strongKeywords ?? [] });
        const normalEval = this.evaluateBannedWords(text, policy);
        const bypass = await this.checkWhitelistBypass(session, policy, text);
        const hasRulePartialHit = strongEval.total > 0 || normalEval.total > 0;
        const hasLinkOrCard = /https?:\/\/|\[(?:小程序|分享卡片|卡片·)/i.test(text);
        const screen = shouldScreenWithAi({
            text,
            mode: policy.aiModerationMode === 'all' ? 'all' : 'hybrid',
            hasRulePartialHit,
            whitelistBypassed: Boolean(bypass && normalEval.total > 0),
            hasLinkOrCard,
        });
        if (!screen.screen)
            return false;
        // 同用户违规后防连环冷却：短窗合并攒批，到期统一送审（最长延迟 8 秒）
        const cooldownSec = Math.max(0, Number(this.config.aiModerationUserCooldownSeconds ?? 30));
        const cooldownKey = `${session.guildId}:${session.userId}`;
        const lastAt = this.aiModerationCooldown.get(cooldownKey) || 0;
        const remainingMs = cooldownSec * 1000 - (Date.now() - lastAt);
        if (!batchedItems && !groupBatchedItems && cooldownSec > 0 && remainingMs > 0) {
            const queue = this.aiModerationPending.get(cooldownKey) || [];
            queue.push({ session, policy, text, messageId: String(session.messageId || '') });
            if (queue.length > 6)
                queue.shift();
            this.aiModerationPending.set(cooldownKey, queue);
            if (!this.aiModerationTimers.has(cooldownKey)) {
                const waitMs = Math.max(1000, Math.min(remainingMs + 200, 8000));
                const timer = setTimeout(() => {
                    this.aiModerationTimers.delete(cooldownKey);
                    const items = this.aiModerationPending.get(cooldownKey) || [];
                    this.aiModerationPending.delete(cooldownKey);
                    if (!items.length)
                        return;
                    const last = items[items.length - 1];
                    this.handleAiModeration(last.session, last.policy, { batchedItems: items, skipGroupBatch: true }).catch((err) => {
                        this._logger.warn(`[ai-moderation] 冷却合并批送审失败: ${String(err)}`);
                    });
                }, waitMs);
                if (typeof timer.unref === 'function')
                    timer.unref();
                this.aiModerationTimers.set(cooldownKey, timer);
            }
            this._logger.info(`[ai-moderation] 冷却合并排队 count=${queue.length} | ${this.sessionTag(session)}`);
            return false;
        }
        // 按群普通闲聊微攒批（Micro-batching）：
        // 带链接/卡片、违禁词部分命中、白名单豁免或明显高危特征立即单审（0 延迟）；
        // 其余普通纯文本群聊按群攒 6 秒（或满 5 条）合并为 1 次调用审核，大幅降低日常闲聊调用频次。
        const fastRiskHit = /(?:加我|加微|私我|私聊领|免费领|兼职|刷单|日结|赚外快|返利|代练|外挂|进群|加群|拉群|扫码|看主页|操你妈|草泥马|nmsl|cnm)/i.test(text);
        const batchWindowMs = Math.max(0, Number(this.config.aiModerationBatchWindowMs ?? 6000));
        const batchMaxItems = Math.max(2, Math.min(10, Number(this.config.aiModerationBatchMaxItems ?? 5)));
        if (
            !batchedItems
            && !groupBatchedItems
            && !extra.skipGroupBatch
            && batchWindowMs > 0
            && screen.reason === 'semantic-review'
            && !fastRiskHit
        ) {
            const gid = String(session.guildId);
            const gQueue = this.aiModerationGroupPending.get(gid) || [];
            const itemUserName = String(session.author?.nick || session.author?.name || session.username || session.userId);
            gQueue.push({
                session,
                policy,
                userId: String(session.userId),
                userName: itemUserName,
                messageId: String(session.messageId || ''),
                text,
            });
            this.aiModerationGroupPending.set(gid, gQueue);
            if (gQueue.length >= batchMaxItems) {
                void this.flushGroupModerationBatch(gid);
                return false;
            }
            if (!this.aiModerationGroupTimers.has(gid)) {
                const timer = setTimeout(() => {
                    void this.flushGroupModerationBatch(gid);
                }, batchWindowMs);
                if (typeof timer.unref === 'function')
                    timer.unref();
                this.aiModerationGroupTimers.set(gid, timer);
            }
            return false;
        }
        const ruleHints = [];
        if (strongEval.total > 0)
            ruleHints.push(`强词部分命中(${strongEval.total}分): ${strongEval.evaluations.map((e) => e.keyword).join('、')}`);
        if (normalEval.total > 0)
            ruleHints.push(`违禁词部分命中(${normalEval.total}分): ${normalEval.evaluations.map((e) => e.keyword).join('、')}`);
        if (bypass)
            ruleHints.push(`命中白名单词「${bypass.keyword}」已被规则豁免，请结合语境判断是否存在夹带绕过`);
        const batchIds = groupBatchedItems
            ? new Set(groupBatchedItems.map((it) => String(it.messageId || '')).filter(Boolean))
            : null;
        const recentRecords = this.ai?.getRecentGroupRecords
            ? this.ai.getRecentGroupRecords(String(session.guildId), 8)
            : [];
        const recentContext = recentRecords
            .filter((r) => {
            const rid = String(r.id || '');
            if (!rid)
                return true;
            if (batchIds)
                return !batchIds.has(rid);
            return rid !== String(session.messageId || '');
        })
            .map((r) => {
            const who = `${r.name || '成员'}${r.userId ? `(#${r.userId})` : ''}`;
            return `${who}: ${String(r.text || '').slice(0, 80)}`;
        });
        const contextNotes = await this.collectModerationContextNotes(String(session.guildId), text);
        const riskStore = this.getAgentStore();
        const prevViolation = this.violationRecords.get(cooldownKey);
        const recentViolationCount = prevViolation ? Number(prevViolation.count || 0) : 0;
        const riskHistory = (!groupBatchedItems && riskStore?.getUserRiskHistory)
            ? riskStore.getUserRiskHistory(String(session.guildId), String(session.userId), { windowDays: 30 })
            : [];
        const riskSummary = riskHistory.length ? computeUserRiskSummary(riskHistory) : null;
        const modelBatchItems = groupBatchedItems
            ? groupBatchedItems.map((it, idx) => {
                const uKey = `${session.guildId}:${it.userId}`;
                const uPrev = this.violationRecords.get(uKey);
                const uHist = riskStore?.getUserRiskHistory
                    ? riskStore.getUserRiskHistory(String(session.guildId), String(it.userId), { windowDays: 30 })
                    : [];
                const uSummary = uHist.length ? computeUserRiskSummary(uHist) : null;
                return {
                    index: idx + 1,
                    userId: it.userId,
                    userName: it.userName,
                    messageId: it.messageId,
                    text: it.text,
                    recentViolationCount: uPrev ? Number(uPrev.count || 0) : 0,
                    userRiskSummary: uSummary?.promptText || '',
                };
            })
            : undefined;
        let targetSession = session;
        let targetPolicy = policy;
        let userName = String(session.author?.nick || session.author?.name || session.username || session.userId);
        const traceId = `mod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const decisionId = this.makeDecisionId();
        const decision = await evaluateModerationWithAi(
            (req) => this.ai.callModelForSubmodule(req, {
                kind: 'moderation',
                groupId: String(session.guildId),
                traceId,
                trigger: groupBatchedItems ? `batch-${groupBatchedItems.length}` : screen.reason,
            }),
            {
                groupId: String(session.guildId),
                userId: String(session.userId),
                userName,
                messageId: String(session.messageId || ''),
                text,
                batchItems: modelBatchItems,
                bannedWords: Array.isArray(policy.bannedWords) ? policy.bannedWords : [],
                strongKeywords: Array.isArray(policy.strongKeywords) ? policy.strongKeywords : [],
                whitelistKeywords: Array.isArray(policy.whitelistKeywords) ? policy.whitelistKeywords : [],
                recentContext,
                recentViolationCount,
                userRiskSummary: riskSummary?.promptText || '',
                ruleHint: ruleHints.join('；'),
                contextNotes,
                maxMuteMinutes: Number(policy.aiModerationMaxMuteMinutes ?? 60),
                allowDelete: policy.autoDeleteViolation !== false,
                allowKickPropose: policy.aiModerationAllowKickPropose !== false,
                dryRun: Boolean(policy.dryRun),
                model: String(this.config.aiModerationModel || '').trim() || this.config.aiModel,
                disableThinking: this.config.aiBackgroundDisableThinking !== false,
                traceId,
            },
        );
        if (!decision.ok || !decision.handled)
            return false;
        let targetText = text;
        if (groupBatchedItems) {
            const rawIdx = Number(decision.targetIndex);
            const picked = (Number.isInteger(rawIdx) && rawIdx >= 1 && rawIdx <= groupBatchedItems.length)
                ? groupBatchedItems[rawIdx - 1]
                : groupBatchedItems[groupBatchedItems.length - 1];
            targetSession = picked.session;
            targetPolicy = picked.policy;
            userName = picked.userName;
            targetText = picked.text;
        }
        const targetCooldownKey = `${targetSession.guildId}:${targetSession.userId}`;
        this.aiModerationCooldown.set(targetCooldownKey, Date.now());
        const actionId = traceId;
        const snippet = targetText.slice(0, 160);
        let deleted = false;
        let status = targetPolicy.dryRun ? 'dry_run' : 'executed';
        let ticketId = '';
        if (decision.deleteMessage && targetPolicy.autoDeleteViolation !== false) {
            if (batchedItems && batchedItems.length > 1) {
                for (const item of batchedItems) {
                    const ok = await this.deleteMessage(item.session, item.policy);
                    if (ok)
                        deleted = true;
                }
            }
            else {
                deleted = await this.deleteMessage(targetSession, targetPolicy);
            }
        }
        if (decision.action === 'warn') {
            if (!targetPolicy.dryRun) {
                this.recordViolation(targetSession, targetPolicy);
                if (targetPolicy.sendViolationNotice) {
                    try {
                        await targetSession.send(this.styleText(`提醒 ${userName}：${decision.reason}（#${decisionId}）`));
                    }
                    catch { /* ignore */ }
                }
            }
        }
        else if (decision.action === 'mute') {
            if (!targetPolicy.dryRun) {
                this.recordViolation(targetSession, targetPolicy);
                const muteRes = await this.mute(targetSession, String(targetSession.userId), decision.muteMinutes, `[AI管控] ${decision.reason}`);
                if (!muteRes.ok)
                    status = 'failed';
                if (targetPolicy.sendViolationNotice) {
                    try {
                        await targetSession.send(this.styleText(muteRes.ok
                            ? `已禁言 ${userName} ${decision.muteMinutes} 分钟（原因：${decision.reason} | #${decisionId}，管理员可发送 [undo] #${decisionId} 撤销）。`
                            : `AI 管控尝试禁言失败：${muteRes.message}`));
                    }
                    catch { /* ignore */ }
                }
            }
        }
        else if (decision.action === 'propose_kick') {
            status = targetPolicy.dryRun ? 'dry_run' : 'pending_approval';
            if (!targetPolicy.dryRun) {
                this.recordViolation(targetSession, targetPolicy);
                const ticket = this.kickApprovals.create({
                    actionId,
                    groupId: String(targetSession.guildId),
                    targetUserId: String(targetSession.userId),
                    targetName: userName,
                    messageId: String(targetSession.messageId || ''),
                    snippet,
                    reason: decision.reason,
                    severity: decision.severity,
                    ttlMinutes: Number(this.config.aiModerationApprovalTtlMinutes ?? 10),
                });
                ticketId = ticket.id;
                const notice = [
                    `[AI管控踢人审批 #${ticket.id}]`,
                    `目标：${userName}（${targetSession.userId}）`,
                    `原因：${decision.reason}`,
                    `请群主/管理员/主人引用本条回复「同意」或「拒绝」，或发送 [approve] #${ticket.id} / [reject] #${ticket.id}（${Number(this.config.aiModerationApprovalTtlMinutes ?? 10)} 分钟内有效）。`,
                ].join('\n');
                try {
                    const sent = await targetSession.send(this.styleText(notice));
                    const noticeId = Array.isArray(sent) ? sent[0] : sent;
                    if (noticeId)
                        this.kickApprovals.bindNoticeMessage(ticket.id, String(noticeId));
                }
                catch { /* ignore */ }
            }
        }
        this._logger.info(`[ai-moderation] id=${decisionId} action=${decision.action} mute=${decision.muteMinutes}m deleted=${deleted} dryRun=${targetPolicy.dryRun} screen=${groupBatchedItems ? `batch-${groupBatchedItems.length}` : screen.reason} reason="${decision.reason}" | ${this.sessionTag(targetSession)}`);
        this.emitModerationAction({
            decisionId,
            actionId,
            ticketId,
            source: 'ai',
            groupId: String(targetSession.guildId),
            userId: String(targetSession.userId),
            userName,
            messageId: String(targetSession.messageId || ''),
            snippet,
            action: decision.action,
            severity: decision.severity,
            deleted,
            durationMin: decision.muteMinutes,
            reason: decision.reason,
            status,
            dryRun: Boolean(targetPolicy.dryRun),
            traceId,
        });
        return true;
    }
    /**
     * 待审入群申请的落盘文件路径。
     * 与 Memory.md 同目录（ctx.baseDir），可用 Koishi 控制台「探索器 Explorer」直接查看。
     */
    getPendingJoinFilePath() {
        const base = (this.ctx && this.ctx.baseDir) || process.cwd();
        const name = (this.config.pendingJoinFileName || 'JoinRequests.md').trim();
        return node_path_1.default.resolve(base, name);
    }
    buildPendingJoinFileContent() {
        const now = new Date().toLocaleString('zh-CN', { hour12: false });
        const items = [...this.pendingJoinRequests.values()];
        const lines = [
            '# 待审入群申请（插件自动维护，可删除本文件重置）',
            '',
            `更新时间：${now}`,
            `待审数量：${items.length}`,
            `有效期：${Math.max(1, this.config.joinRequestReviewTtlMinutes || 30)} 分钟`,
            '',
        ];
        if (items.length) {
            lines.push('| 编号 | 群号 | 申请人 | 验证信息 | 申请时间 |', '| --- | --- | --- | --- | --- |');
            for (const item of items) {
                const comment = String(item.comment || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
                const created = new Date(item.createdAt).toLocaleString('zh-CN', { hour12: false });
                lines.push(`| ${item.code} | ${item.guildId} | ${item.userId} | ${comment} | ${created} |`);
            }
        }
        else {
            lines.push('（当前没有待审核的入群申请）');
        }
        // 机器可读区段：启动时据此恢复内存 Map
        lines.push('', '<!-- PENDING-JOIN-REQUESTS:JSON -->', '```json', JSON.stringify(items), '```');
        return lines.join('\n') + '\n';
    }
    /** 立即把待审单写入 MD（供 dispose / 去抖到期调用） */
    async persistPendingJoinRequestsNow() {
        const p = this.getPendingJoinFilePath();
        try {
            await this.runPendingJoinWriteLocked(async () => {
                await node_fs_1.default.promises.writeFile(p, this.buildPendingJoinFileContent(), 'utf8');
            });
        }
        catch (error) {
            this._logger.warn(`[join-review] 待审单落盘失败: ${String(error)}`);
        }
    }
    /** 去抖落盘：入群申请是低频事件，合并多次写入避免频繁 I/O */
    schedulePendingJoinPersist(delayMs = 500) {
        if (this._pendingJoinSaveTimer)
            clearTimeout(this._pendingJoinSaveTimer);
        this._pendingJoinSaveTimer = setTimeout(() => {
            this._pendingJoinSaveTimer = null;
            this.persistPendingJoinRequestsNow().catch(() => { /* 已内部记录日志 */ });
        }, delayMs);
        if (typeof this._pendingJoinSaveTimer.unref === 'function')
            this._pendingJoinSaveTimer.unref();
    }
    /** 卸载/重启前的同步兜底：写失败只记日志，不阻塞退出 */
    flushPendingJoinRequests() {
        if (this._pendingJoinSaveTimer) {
            clearTimeout(this._pendingJoinSaveTimer);
            this._pendingJoinSaveTimer = null;
        }
        try {
            node_fs_1.default.writeFileSync(this.getPendingJoinFilePath(), this.buildPendingJoinFileContent(), 'utf8');
        }
        catch (error) {
            this._logger.warn(`[join-review] 退出前落盘待审单失败: ${String(error)}`);
        }
    }
    /**
     * 启动时从 MD 恢复待审单，并顺手清掉已过期的编号。
     * 这样重启不再丢审核单；超过 TTL 的自然失效。
     */
    loadPendingJoinRequests() {
        const p = this.getPendingJoinFilePath();
        let raw;
        try {
            if (!node_fs_1.default.existsSync(p))
                return;
            raw = node_fs_1.default.readFileSync(p, 'utf8');
        }
        catch (error) {
            this._logger.warn(`[join-review] 读取待审单文件失败: ${String(error)}`);
            return;
        }
        const match = raw.match(/<!-- PENDING-JOIN-REQUESTS:JSON -->\s*```json\s*([\s\S]*?)```/);
        if (!match) {
            this._logger.warn(`[join-review] 待审单文件缺少数据区段，已忽略: ${p}`);
            return;
        }
        let records = [];
        try {
            const parsed = JSON.parse(match[1].trim());
            if (Array.isArray(parsed))
                records = parsed;
        }
        catch (error) {
            this._logger.warn(`[join-review] 待审单数据区段解析失败: ${String(error)}`);
            return;
        }
        let restored = 0;
        let dropped = 0;
        for (const item of records) {
            const code = String(item?.code || '').trim().toUpperCase();
            const flag = String(item?.flag || '').trim();
            const guildId = String(item?.guildId || '').trim();
            const userId = String(item?.userId || '').trim();
            const createdAt = Number(item?.createdAt);
            if (!code || !flag || !guildId || !userId || !Number.isFinite(createdAt)) {
                dropped += 1;
                continue;
            }
            this.pendingJoinRequests.set(code, {
                code,
                flag,
                guildId,
                userId,
                comment: String(item?.comment || ''),
                createdAt,
            });
            this.pendingJoinRequestFlags.set(flag, code);
            restored += 1;
        }
        // 清理过期项（沿用 TTL 配置）
        this.cleanupPendingJoinRequests();
        const alive = this.pendingJoinRequests.size;
        dropped += restored - alive;
        if (records.length) {
            this._logger.info(`[join-review] 已恢复待审入群申请 ${alive} 条（读取 ${records.length} 条，过期/无效 ${Math.max(0, dropped)} 条）`);
        }
        if (alive !== records.length)
            this.schedulePendingJoinPersist();
    }
    cleanupPendingJoinRequests() {
        const ttlMs = Math.max(1, this.config.joinRequestReviewTtlMinutes || 30) * 60 * 1000;
        const now = Date.now();
        for (const [code, item] of this.pendingJoinRequests) {
            if (now - item.createdAt <= ttlMs)
                continue;
            this.pendingJoinRequests.delete(code);
            this.pendingJoinRequestFlags.delete(item.flag);
        }
    }
    generateJoinRequestCode() {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        for (let i = 0; i < 16; i += 1) {
            let code = '';
            for (let j = 0; j < 6; j += 1) {
                code += chars[Math.floor(Math.random() * chars.length)];
            }
            if (!this.pendingJoinRequests.has(code))
                return code;
        }
        return `${Date.now().toString(36).toUpperCase().slice(-6)}`;
    }
    parseJoinRequestReviewText(text) {
        let source = String(text).trim();
        if (!source)
            return null;
        // 去掉可能的命令前缀（如 [bot]）
        source = source.replace(/^\[[^\]]+\]\s*/, '').trim();
        // 只接受英文触发词（[记忆] 新规）：approve [编号] [理由] / reject [编号] [理由]，编号可省略
        const approveMatch = source.match(/^(approve|ok|yes|accept|pass)\s*(?:join|request)?\s*#?([A-Za-z0-9]{4,12})?\s*([\s\S]*)$/i);
        if (approveMatch) {
            return { approve: true, code: approveMatch[2] ? approveMatch[2].toUpperCase() : '', reason: (approveMatch[3] || '').trim() };
        }
        const rejectMatch = source.match(/^(reject|deny|no|refuse)\s*(?:join|request)?\s*#?([A-Za-z0-9]{4,12})?\s*([\s\S]*)$/i);
        if (rejectMatch) {
            return { approve: false, code: rejectMatch[2] ? rejectMatch[2].toUpperCase() : '', reason: (rejectMatch[3] || '').trim() };
        }
        return null;
    }
    async handleJoinRequestReviewMessage(session) {
        if (!this.resolveJoinReviewEnabled(session))
            return false;
        if (session.platform !== 'onebot' || !session.guildId)
            return false;
        const parsed = this.parseJoinRequestReviewText(this.getMessageText(session));
        if (!parsed)
            return false;
        const auth = await this.authorizeCommand('review-join-request', session);
        if (!auth.ok)
            return false;
        const result = await this.reviewJoinRequestDecision(session, parsed.code, parsed.approve, parsed.reason);
        this.logCommandResult('review-join-request', result, session, { code: parsed.code, approve: parsed.approve, from: 'message' });
        await session.send(this.styleText(result.message));
        return true;
    }
    resolveJoinReviewEnabled(session) {
        const guildId = this.normalizeGuildId(session?.guildId);
        const rule = findGroupRule(this.config.groupRules, guildId, (value) => this.normalizeGuildId(value));
        if (typeof rule?.enableJoinRequestReview === 'boolean')
            return rule.enableJoinRequestReview;
        return !!this.config.enableJoinRequestReview;
    }
    async fetchStrangerInfo(bot, userId) {
        if (!bot || !userId)
            return null;
        // 兼容不同 OneBot 适配器的方法命名
        try {
            if (typeof bot.getStrangerInfo === 'function')
                return await bot.getStrangerInfo(userId, true);
        }
        catch { /* ignore */ }
        try {
            if (typeof bot.get_stranger_info === 'function')
                return await bot.get_stranger_info(userId, true);
        }
        catch { /* ignore */ }
        return null;
    }
    buildJoinRequestPrompt(applicant, extra) {
        const lines = [
            '检测到新的入群申请，请管理员审核：',
            `QQ号：${applicant.userId}`,
        ];
        if (extra?.nickname)
            lines.push(`昵称：${extra.nickname}`);
        if (extra?.sex)
            lines.push(`性别：${extra.sex}`);
        if (extra?.age !== undefined && extra.age !== '')
            lines.push(`年龄：${extra.age}`);
        if (extra?.level)
            lines.push(`QQ等级：${extra.level}`);
        lines.push(`验证信息：${applicant.comment || '(无)'}`);
        lines.push(`approve: approve [reason] | reject: reject [reason]`);
        return lines.join('\n');
    }
    async handleGuildMemberRequest(session) {
        if (!this.resolveJoinReviewEnabled(session))
            return;
        if (!this.isPlatformAllowed(session.platform))
            return;
        if (session.platform !== 'onebot')
            return;
        if (!session.guildId || !session.messageId || !session.userId)
            return;
        this.cleanupPendingJoinRequests();
        if (this.pendingJoinRequestFlags.has(session.messageId))
            return;
        const code = this.generateJoinRequestCode();
        const item = {
            code,
            flag: session.messageId,
            guildId: session.guildId,
            userId: session.userId,
            comment: (session.content || '').trim(),
            createdAt: Date.now(),
        };
        this.pendingJoinRequests.set(code, item);
        this.pendingJoinRequestFlags.set(item.flag, code);
        // 落盘待审单：重启后仍可审核
        this.schedulePendingJoinPersist();
        // 尽力获取申请者信息（昵称/性别/年龄/等级/头像）
        let extra = {};
        const bot = this.getOneBotApi(session);
        const info = await this.fetchStrangerInfo(bot, session.userId);
        if (info) {
            const nickname = info.nickname || info.card || info.name || '';
            let sex = info.sex || info.gender || '';
            if (sex === 'male')
                sex = '男';
            else if (sex === 'female')
                sex = '女';
            else if (sex === 'unknown' || sex === '')
                sex = '未知';
            const level = (info.level !== undefined && info.level !== null) ? String(info.level) : '';
            extra = {
                nickname,
                sex: sex || '',
                age: info.age,
                level,
                avatarUrl: `https://q1.qlogo.cn/g?b=qq&nk=${encodeURIComponent(session.userId)}&s=640`,
            };
        }
        const prompt = this.buildJoinRequestPrompt(item, extra);
        try {
            if (extra?.avatarUrl) {
                // 直接把头像图片发到群里，而不是给链接
                await session.send([koishi_1.h.text(this.styleText(prompt)), koishi_1.h.image(extra.avatarUrl)]);
            }
            else {
                await session.send(this.styleText(prompt));
            }
            this.logCommandResult('join-request', { ok: true, message: 'join request notice sent' }, session, { target: item.userId });
        }
        catch (error) {
            this.logCommandResult('join-request', { ok: false, message: `join request notice failed: ${String(error)}` }, session, { target: item.userId });
        }
    }
    async reviewJoinRequestDecision(session, code, approve, reason) {
        this.cleanupPendingJoinRequests();
        let item;
        const key = (code || '').trim().toUpperCase();
        if (key) {
            item = this.pendingJoinRequests.get(key);
            if (!item)
                return { ok: false, message: `未找到审核编号 ${key}，可能已处理或已过期。` };
            if (session.guildId !== item.guildId)
                return { ok: false, message: `审核编号 ${key} 不属于当前群。` };
        }
        else {
            // 无编号：取当前群最近一条待审核申请
            const candidates = [...this.pendingJoinRequests.values()].filter((x) => x.guildId === session.guildId);
            if (!candidates.length)
                return { ok: false, message: '当前没有待审核的入群申请。' };
            item = candidates[candidates.length - 1];
        }
        const plan = {
            action: approve ? 'approve-join-request' : 'reject-join-request',
            groupId: item.guildId,
            targetId: item.userId,
            reason: `${reason || ''}`,
        };
        if (this.isDryRun(session))
            return this.createDryRunResult(plan);
        const bot = session.bot;
        if (!bot?.handleGuildMemberRequest) {
            return { ok: false, message: '当前适配器不支持处理入群申请。', plan };
        }
        try {
            await bot.handleGuildMemberRequest(item.flag, approve, reason || '');
            this.pendingJoinRequests.delete(item.code);
            this.pendingJoinRequestFlags.delete(item.flag);
            // 处理完立即更新落盘，避免重启后又被当成待审
            this.schedulePendingJoinPersist();
            return {
                ok: true,
                message: approve
                    ? `已放行入群申请：${item.userId}`
                    : `已拒绝入群申请：${item.userId}`,
                plan,
            };
        }
        catch (error) {
            return { ok: false, message: `处理入群申请失败: ${String(error)}`, plan };
        }
    }
    async formatTargetDisplay(session, targetId, rawTarget) {
        if (!targetId)
            return '';
        const fromAt = rawTarget?.match(/name="([^"]+)"/)?.[1]?.trim();
        if (!session?.guildId || session.platform !== 'onebot') {
            return fromAt ? `${fromAt}(${targetId})` : targetId;
        }
        const onebot = this.getOneBotApi(session);
        const groupId = this.toGroupId(session);
        const uid = Number(targetId);
        if (!onebot?.getGroupMemberInfo || groupId == null || !Number.isFinite(uid)) {
            return fromAt ? `${fromAt}(${targetId})` : targetId;
        }
        try {
            const info = await onebot.getGroupMemberInfo(groupId, uid, true);
            const name = info.card?.trim() || info.nickname?.trim() || fromAt;
            return name ? `${name}(${targetId})` : targetId;
        }
        catch {
            return fromAt ? `${fromAt}(${targetId})` : targetId;
        }
    }
    async getTargetRole(session, targetId) {
        const onebot = this.getOneBotApi(session);
        const groupId = this.toGroupId(session);
        if (!onebot?.getGroupMemberInfo || groupId == null)
            return null;
        try {
            const info = await onebot.getGroupMemberInfo(groupId, targetId, true);
            if (info.role === 'owner' || info.role === 'admin' || info.role === 'member')
                return info.role;
            return null;
        }
        catch {
            return null;
        }
    }
    createDryRunResult(plan) {
        return {
            ok: true,
            message: 'dry-run: no action executed',
            plan,
        };
    }
    async planDemoAction(groupId, reason) {
        const plan = {
            action: 'demo',
            groupId,
            reason,
        };
        return {
            ok: true,
            message: this.config.dryRun ? 'dry-run: no action executed' : 'action executor not implemented yet',
            plan,
        };
    }
    async kick(session, target, rejectAddRequest = false, reason) {
        const targetIdRaw = this.parseTargetId(target);
        const targetId = Number(targetIdRaw);
        const groupId = this.toGroupId(session);
        if (!targetIdRaw || !Number.isFinite(targetId)) {
            return { ok: false, message: '目标 QQ 号无效。' };
        }
        if (groupId == null) {
            return { ok: false, message: '请在群聊中执行该命令。' };
        }
        const plan = {
            action: 'kick',
            groupId: String(groupId),
            targetId: targetIdRaw,
            reason,
        };
        if (this.isDryRun(session))
            return this.createDryRunResult(plan);
        const role = await this.getTargetRole(session, targetId);
        if (role === 'owner') {
            return { ok: false, message: '不能对群主执行踢人操作。' };
        }
        const res = await execGuildKick(session, groupId, targetId, rejectAddRequest);
        if (res.ok) {
            // 手动踢出 → 加入本群黑名单
            await this.recordKickToBlacklist(session, targetIdRaw);
            return { ok: true, message: `已执行踢人: ${targetIdRaw}`, plan };
        }
        return {
            ok: false,
            message: res.unsupported1404 ? res.error : `踢人失败: ${String(res.error || 'unknown')}`,
            plan,
        };
    }
    async mute(session, target, minutes, reason) {
        const targetIdRaw = this.parseTargetId(target);
        const targetId = Number(targetIdRaw);
        const groupId = this.toGroupId(session);
        if (!targetIdRaw || !Number.isFinite(targetId)) {
            return { ok: false, message: '目标 QQ 号无效。' };
        }
        if (groupId == null) {
            return { ok: false, message: '请在群聊中执行该命令。' };
        }
        if (!Number.isFinite(minutes) || minutes <= 0) {
            return { ok: false, message: '禁言时长必须为正整数分钟（上限 30 天）。' };
        }
        const requestedMinutes = Math.floor(minutes);
        const capped = requestedMinutes > 43200;
        const effectiveMinutes = Math.min(requestedMinutes, 43200);
        const duration = effectiveMinutes * 60;
        const plan = {
            action: 'mute',
            groupId: String(groupId),
            targetId: targetIdRaw,
            reason: reason ? `${reason}; minutes=${requestedMinutes}` : `minutes=${requestedMinutes}`,
        };
        if (this.isDryRun(session))
            return this.createDryRunResult(plan);
        if (this.config.allowedUserIds.includes(targetIdRaw)) {
            const actorRole = await this.resolveMemberRole(session);
            const bypass = this.config.allowAdminBypassWhitelistMute && (actorRole === 'owner' || actorRole === 'admin');
            if (!bypass) {
                return { ok: false, message: '目标账号在白名单保护中，禁止禁言。' };
            }
        }
        const role = await this.getTargetRole(session, targetId);
        if (role === 'owner') {
            return { ok: false, message: '喵~ 群主无法被禁言。' };
        }
        if (role === 'admin' && !await this.isBotOwnerInGroup(session)) {
            return { ok: false, message: '喵~ bot 不是群主，不能对管理员禁言。' };
        }
        const res = await execGuildMute(session, groupId, targetId, duration, reason || '');
        if (res.ok) {
            const capNote = capped ? '（已按 30 天上限处理）' : '';
            return { ok: true, message: `已执行禁言: ${targetIdRaw}, ${effectiveMinutes} 分钟${capNote}`, plan };
        }
        return {
            ok: false,
            message: res.unsupported1404 ? res.error : `禁言失败: ${String(res.error || 'unknown')}`,
            plan,
        };
    }
    async unmute(session, target, reason) {
        const targetIdRaw = this.parseTargetId(target);
        const targetId = Number(targetIdRaw);
        const groupId = this.toGroupId(session);
        if (!targetIdRaw || !Number.isFinite(targetId)) {
            return { ok: false, message: '目标 QQ 号无效。' };
        }
        if (groupId == null) {
            return { ok: false, message: '请在群聊中执行该命令。' };
        }
        const plan = {
            action: 'unmute',
            groupId: String(groupId),
            targetId: targetIdRaw,
            reason,
        };
        if (this.isDryRun(session))
            return this.createDryRunResult(plan);
        const role = await this.getTargetRole(session, targetId);
        if (role === 'owner') {
            return { ok: false, message: '不能对群主执行解禁言操作。' };
        }
        const res = await execGuildMute(session, groupId, targetId, 0, reason || '');
        if (res.ok) {
            return { ok: true, message: `已执行解禁言: ${targetIdRaw}`, plan };
        }
        return {
            ok: false,
            message: res.unsupported1404 ? res.error : `解禁言失败: ${String(res.error || 'unknown')}`,
            plan,
        };
    }
    async setAdmin(session, target, enable, reason) {
        const targetIdRaw = this.parseTargetId(target);
        const targetId = Number(targetIdRaw);
        const groupId = this.toGroupId(session);
        if (!targetIdRaw || !Number.isFinite(targetId)) {
            return { ok: false, message: '目标 QQ 号无效。' };
        }
        if (groupId == null) {
            return { ok: false, message: '请在群聊中执行该命令。' };
        }
        const plan = {
            action: enable ? 'set-admin' : 'unset-admin',
            groupId: String(groupId),
            targetId: targetIdRaw,
            reason,
        };
        if (this.isDryRun(session))
            return this.createDryRunResult(plan);
        const onebot = this.getOneBotApi(session);
        if (!onebot?.setGroupAdmin) {
            return { ok: false, message: '当前会话不支持 OneBot 设管理接口。' };
        }
        const role = await this.getTargetRole(session, targetId);
        if (role === 'owner') {
            return { ok: false, message: '群主不需要设置管理员。' };
        }
        try {
            await onebot.setGroupAdmin(groupId, targetId, enable);
            return { ok: true, message: enable ? `已设置管理员: ${targetIdRaw}` : `已取消管理员: ${targetIdRaw}`, plan };
        }
        catch (error) {
            return { ok: false, message: `设置管理员失败: ${String(error)}`, plan };
        }
    }
}
exports.QQGroupManagerService = QQGroupManagerService;
exports.parseReminderText = parseReminderText;
exports.paginateMemoryList = paginateMemoryList;
