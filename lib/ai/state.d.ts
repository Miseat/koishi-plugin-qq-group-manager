/**
 * AI 会话状态：按群维护环形上下文、计数器、冷却与点名跟随。
 *
 * 与旧版的区别：
 * - 机器人自己的发言也会进入上下文（self 记录），不会"说完就忘"；
 * - 每条记录带时间、群名片、角色、引用；
 * - 计数器独立于"是否入上下文"，便于触发策略单独演进。
 */
import type { RenderedImage, RenderedQuote } from '../core/text';
export interface ChatRecord {
    id: string;
    userId: string;
    name: string;
    role?: string;
    text: string;
    images: RenderedImage[];
    quote?: RenderedQuote;
    /** 合并转发子消息的渲染文本（读不到时为空） */
    forwardText?: string;
    /** 本条消息 @ 到的 QQ 号（不含 bot 自己） */
    mentions: string[];
    /** 本条消息是否 @ 了 bot */
    atBot: boolean;
    self: boolean;
    at: number;
    /** 持久化稳定单调序号（每群递增），用于块级裁剪锚点与记忆溯源 */
    seq?: number;
    /** 本条消息命中的话题标识（轻量提取或状态机分配），用于话题边界对齐 */
    topicId?: string;
    /** 指令类消息：进入上下文但不参与触发/计数 */
    command?: boolean;
}
export interface ChunkedEvictionOptions {
    /** 高水位（达到此条数时触发整块裁剪） */
    highWatermark: number;
    /** 低水位（裁剪后保留的大致条数，默认约为高水位的 65%） */
    lowWatermark?: number;
    /** 总字符安全阀（防超长转发/长文刷屏拉爆 token，0 表示不限） */
    maxChars?: number;
    /** 自然断点时间间隔阈值（毫秒，默认 5 分钟） */
    gapMs?: number;
}
export interface FollowupState {
    userId: string;
    expiresAt: number;
    turns: number;
    lastText: string;
}
export interface WorkingThreadEntry {
    /** 类型：tool（工具检索结论/链接）| pending（本轮承诺/未完事项） */
    kind: 'tool' | 'pending';
    /** 关联触发人 QQ 号（可选） */
    userId?: string;
    /** 精炼摘要（≤140字） */
    summary: string;
    /** 顺手提取的关键 URL（最多 2 条） */
    urls?: string[];
    at: number;
    expiresAt: number;
}
export interface LastPassRecord {
    userId: string;
    text: string;
    at: number;
}
export declare class GroupState {
    records: ChatRecord[];
    /** 自上次"完整考虑"（真正调用了模型）以来累计的消息数 */
    counter: number;
    lastAttemptAt: number;
    /** 上次发「冷却中」提示的时间，用于避免 @ 刷屏时反复提示 */
    lastCooldownNoticeAt: number;
    /** 伪随机加成：随机未命中时累加，命中后归零 */
    randomBoost: number;
    /** 内存兜底单调序号（当无持久化 seq 返回时使用） */
    nextLocalSeq: number;
    inFlight: boolean;
    followup: FollowupState | null;
    /** 跨轮对话线程工作记忆（持久化到 qqgm-ai-state.json，每群最多 3 条，TTL 30min） */
    thread: WorkingThreadEntry[];
    /** 最近一次 <pass/> 放弃接话记录（用于检测 60s 内用户追问，驱动对话反思） */
    lastPass: LastPassRecord | null;
    seen: Map<string, number>;
    /** 挤压上下文，返回被挤出的消息（按时间先后）。 */
    trim(window: number): ChatRecord[];
    /** @returns 本次被挤出的消息，供外部做归纳 */
    push(record: ChatRecord, window: number): ChatRecord[];
    /** 估算一条记录进入提示词的大致字符数（用于安全阀） */
    private recordChars;
    /**
     * 双水位块级裁剪（Chunked Eviction）+ 话题/时间自然断点对齐：
     * - 未触达高水位且未超字符安全阀时，绝不裁剪头部，确保前缀缓存连续命中；
     * - 触达高水位时，优先在时间间隔 ≥ gapMs 或 topicId 切换处一次性整块裁出，
     *   保留话题完整度，并把整块送入记忆归纳与溯源。
     */
    pushChunked(record: ChatRecord, options: ChunkedEvictionOptions): ChatRecord[];
    /** 写入一条跨轮工作记忆（自动去重、裁剪过期项，最多保留 maxItems 条） */
    pushThreadEntry(entry: WorkingThreadEntry, maxItems?: number): void;
    /** 返回当前未过期的跨轮工作记忆（渲染为紧凑单行提示，放 user 尾部不破坏前缀缓存） */
    activeThreadNotes(now?: number, maxItems?: number): string[];
    /** 事件去重：同一 messageId 15 秒内只处理一次 */
    isDuplicate(key: string, now: number): boolean;
}
export declare class AiState {
    private groups;
    get(key: string): GroupState;
    peek(key: string): GroupState | undefined;
    /** 持久化用：遍历所有会话状态 */
    entries(): Array<[string, GroupState]>;
    /** 持久化用：恢复一个会话状态 */
    set(key: string, state: GroupState): void;
    clear(): void;
}
