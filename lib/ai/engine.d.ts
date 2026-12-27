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
import { AiState, ChatRecord } from './state';
import { ChatProvider } from './provider';
import { EphemeralTopicCache } from './topic-cache';
import { BurstCoordinator } from './burst';
import { RenderedImage, RenderedQuote } from '../core/text';
import { AiHookRegistry } from './hooks';
import { runToolLoop } from './tools/loop';
import { GroupBudgetGuard } from './agent/budget-guard';
export interface AiHost {
    config: any;
    logger: any;
    /** SDK v1 门面（主插件注入；测试中可为空） */
    sdk?: any;
    /** 进程级事件总线（等价于 sdk.events） */
    events?: any;
    getOneBotApi(session: any): any;
    toGroupId(session: any): number | null;
    extractImages(session: any): RenderedImage[];
    fetchQuotedImages?(session: any, quote: any): Promise<RenderedImage[]>;
    resolveImage(ref: string, session: any): Promise<string>;
    sendReply(session: any, text: string, options?: {
        quoteId?: string;
        allowAtAll?: boolean;
        noQuote?: boolean;
    }): Promise<void>;
    /** 发送系统提示（不引用、不进入 AI 上下文），用于冷却提示等 */
    sendNotice?(session: any, text: string): Promise<void>;
    /** 写入一条记忆（管理员/主人受控 save_memory 工具使用） */
    saveMemoryToFile?(userId: string, content: string, scope: any, label?: string): Promise<any>;
    /** 写入自动归纳记忆：add = 新条目；remove = 需要被压缩替换掉的旧条目 */
    commitAutoMemory?(scope: {
        kind: 'group' | 'private';
        id: string;
    } | null, payload: {
        add: string;
        remove?: string[];
        label?: string;
        category?: string;
    }): Promise<void>;
    readMemoryFile(scope?: {
        kind: 'group' | 'private';
        id: string;
    } | null): Promise<string>;
}
export interface AiDeps {
    provider?: ChatProvider;
    memoryProvider?: ChatProvider;
    state?: AiState;
    rng?: () => number;
    now?: () => number;
    fetchImpl?: typeof fetch;
    /**
     * 钩子注册表。主插件会传入进程级共享实例；不传则每次新建，
     * 保证测试/多实例之间互不串钩子。
     */
    hooks?: AiHookRegistry;
}
export declare class AiEngine {
    readonly state: AiState;
    /** 外部插件扩展点：提示词风格段 + 输出过滤 */
    readonly hooks: AiHookRegistry;
    private provider;
    private memoryProvider;
    private names;
    private rng;
    private now;
    private fetchImpl;
    private host;
    private config;
    private searchCache;
    private searchRate;
    private searchUnsupportedUntil;
    /** 自动归纳：按作用域累计被挤出的消息 */
    private learnStore;
    /** 自动归纳：每个作用域每天的次数，防刷额度 */
    private learnDaily;
    /** 自动归纳：空闲兜底定时器 */
    private learnTimer;
    /** 状态持久化：退出/定时把上下文与待归纳桶写到 data/qqgm-ai-state.json */
    private persistEnabled;
    private persistTimer;
    /** 按群日预算硬上限守护 */
    readonly budgetGuard: GroupBudgetGuard;
    /** 对话反思限流器（每群每小时最多 6 次） */
    private readonly dialogueReflectionLimiter;
    /** 短期新话题缓存池（与长期记忆严格单向隔离） */
    readonly topicCache: EphemeralTopicCache;
    /** 主动发言前置多句攒批与平滑衰减内置 CD 协调器 */
    readonly burstCoordinator: BurstCoordinator;
    /** 按群内存缓存最近加载的长期记忆锚点（仅用于 record() 同步判定是否命中旧池，不反写新话题槽） */
    private memoryAnchorsCache;
    constructor(host: AiHost, deps?: AiDeps);
    /** 持久化文件路径（Koishi 数据目录下） */
    private stateFilePath;
    /** 精简一条记录用于落盘：去掉图片（Data URL 太大），文本做上限 */
    private slimRecord;
    private reviveRecord;
    /**
     * 恢复上次退出时的状态。
     *
     * - 最近上下文：只恢复 6 小时以内的，避免重启后把很久以前的消息当成“最近”；
     * - 未归纳消息桶：全部恢复（它们还没变成记忆，丢了就真丢了）；
     * - 计数、模型调用冷却、伪随机加成、点名跟随：一并恢复。
     */
    private restorePersistedState;
    /** 落盘当前状态（同步、原子替换，dispose 时调用） */
    private flushPersistedState;
    private snapshotState;
    /** 防抖落盘：状态变化频繁，最多 3 秒写一次 */
    private schedulePersist;
    private groupKey;
    private ruleFor;
    /**
     * 读配置：该群 groupRules 里有同名非空值就用它，否则回落到全局。
     * 这样频率限制（阈值/概率/模型调用冷却）可以按群单独设置。
     */
    private setting;
    resolveEnabled(session: any): boolean;
    private get contextWindow();
    private get selfName();
    private activePersona;
    private get personaPrompt();
    private get maxReplyChars();
    /** 上下文分区随记忆库一起启用；记忆关掉时不额外读文件、不加标签。 */
    private get poolContextEnabled();
    private get debugPrompt();
    /**
     * 历史上下文按字数裁剪（aiContextMaxChars，0=不限）。
     * 从最新往前累加，至少保留最近 4 条，避免一刀切掉当前对话。
     */
    private clampContext;
    /** 限制外部插件注入的风格段长度（aiStyleMaxChars，0=不限） */
    private clampStyle;
    /** 是否像指令（这类消息不进上下文，避免污染） */
    private isCommandLike;
    /** 记录一条群消息；返回落库后的记录（指令类返回 null） */
    record(session: any): Promise<ChatRecord | null>;
    /** 非阻塞落库群历史消息与更新话题生命周期状态机，并将稳定 seq 与 topicId 回绑到 record */
    private persistMessageAndTopic;
    /** 追加一条系统注记（复读等），不进计数、不触发 */
    note(text: string, groupKey?: string, session?: any): void;
    /** 机器人自己发出的消息：写回上下文，解决"说完就忘" */
    recordSelf(session: any, text: string, id?: string, quote?: RenderedQuote): void;
    /** 主动话题等非 handle 路径发消息后，补一条自身发言到上下文 */
    recordSelfText(groupId: string, text: string): void;
    /** 发送失败时撤回预先写入的自身发言，避免上下文出现没发出去的话 */
    private removeSelfRecord;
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
    private emitEvicted;
    /** 归纳并（可选）回推到原会话 */
    /** 启动空闲兜底定时器；每 5 分钟检查一次 */
    private startLearnTimer;
    /** 资源清理：落盘状态、停止定时器、清空缓存 */
    dispose(): void;
    private learnAndReport;
    /** 把一批消息归纳成一条记忆并写入对应作用域；返回写入结果或 null */
    /** 解析会话对应的记忆作用域 */
    private scopeForSession;
    /**
     * [memory] summarize：立即触发一次归纳。
     *
     * 优先用「已被挤出、还没归纳」的待归纳桶；桶空时退化为最近上下文，
     * 这样手动触发不会因为还没挤出消息而什么都不做。
     */
    learnNow(session: any): Promise<{
        ok: boolean;
        entries: number;
        text: string;
        reason: string;
    }>;
    /**
     * [memory] organize：立即整理一次。
     *
     * 把每个分类里 ≥2 条的自动记忆合并成 1 条；手动记忆不动。
     */
    organizeNow(session: any): Promise<{
        ok: boolean;
        before: number;
        categories: number;
        removed: number;
        after: number;
        reason: string;
    }>;
    private summarizeRecords;
    /**
     * 自动归纳写入策略（分类版）：
     *   - 记忆按分类存，一条只属于一类；
     *   - 同一分类累计 N 条（默认 5）时，把最早的 N-1 条 + 本次压成 1 条；
     *   - 自动记忆总数超过上限（默认 15）时，压缩条数最多的分类里最老的一组；
     *   - 压缩失败时退回普通追加，不丢数据，下次归纳会再试。
     */
    private saveLearnedMemory;
    /** 调模型把若干条同分类自动记忆压成一条更短的 */
    private consolidateMemories;
    private findBot;
    private isMention;
    private addressesOthers;
    private startFollowup;
    private bumpFollowup;
    /**
     * 点名跟随只做「明显不是同一次对话」的硬过滤：换人、@ 别人、命令、纯表情、明确换话题。
     * 是否真的在继续刚才的话题交给模型判断（followup 时允许 <pass/>），
     * 不再用词交集比例猜语义。
     */
    private getFollowup;
    /** 被动回复（@ / 点名跟随）不清零主动接话计数，否则群里越 @ 越不主动。 */
    private resetActiveCounter;
    private loadMemoryContext;
    /**
     * 被 @ 但处于模型调用冷却时，在群里提示还剩多久。
     *
     * 只发本地短句，不调用模型；同一群按 aiCooldownNoticeIntervalSeconds 限流，
     * 避免有人连续 @ 时刷屏。
     */
    private sendCooldownNotice;
    handle(session: any): Promise<void>;
    private executeReply;
    /** 清洗外部文本，移除控制符与换行，防止跨轮工作记忆带入提示词注入 */
    private sanitizeThreadField;
    /** 从外部不可信工具（web_search / read_webpage）中仅提取结构化字段（query / title / url），绝不直接截取网页正文 */
    private extractStructuredToolSummary;
    /** 提炼本轮工具结论/链接与未完事项写入跨轮对话线程（放 user 尾部，不破坏前缀缓存） */
    private recordWorkingThread;
    /** 对话纠错/误跳过追问异步反思：带限流、source=reflection 隔离与防重写护栏 */
    private maybeTriggerDialogueReflection;
    /** 发事件到 SDK 总线；监听器异常不能影响回复。 */
    private emit;
    private getMemoryProvider;
    /**
     * 统一模型调用入口：测量 model_ms、归一化 usage/失败原因，并发 ai.request.start/end。
     * 所有 provider.chat 调用都应走这里，监控插件才能覆盖成功/失败/重试。
     */
    private callModel;
    /** 供外部插件（如私聊插件）复用同一个模型 provider。 */
    chat(request: any): Promise<any>;
    /** 群内长时间没人说话时，生成一条主动话题：带时间/季节、最近上下文、相关记忆和联网结果。 */
    idleTopic(groupId: string): Promise<string>;
    /** 返回某群最近 N 条群聊记录，供 AI 管控等模块读取上下文。 */
    getRecentGroupRecords(groupId: string, limit?: number): ChatRecord[];
    /** 暴露给群管 AI 等同进程子模块复用主插件的 provider + 监控埋点。 */
    callModelForSubmodule(request: any, meta: {
        kind: string;
        groupId?: string;
        traceId?: string;
        trigger?: string;
    }): Promise<any>;
    runModelToolLoop(options: Omit<Parameters<typeof runToolLoop>[1], 'context'> & {
        context?: Parameters<typeof runToolLoop>[1]['context'];
    }, meta: {
        kind: string;
        groupId?: string;
        traceId?: string;
        trigger?: string;
    }): Promise<import("./tools/types").ToolLoopResult>;
    /** 为大模型构造 `web_search` 与 `read_webpage` 工具（零额外 Key，跨模型通用）。 */
    private buildSearchTools;
    /** 需要时调用 DeepSeek Search API；失败/不支持/没结果都返回空串，继续普通回复。 */
    private webSearch;
    /** 模型自己都说不知道/搜不了时，补一次搜索再重写；只在不认识的问题上多一次调用。 */
    private shouldReviseWithSearch;
    /** 渲染合并转发里的单条节点正文（支持文本/图片/表情/卡片/嵌套转发，不再一刀切替成 [图片]） */
    private formatForwardNodeContent;
    /** 读取合并转发的子消息，压成一行行文本；读不到就返回空串。 */
    private readForwards;
    private recentImageSources;
    private collectImagesWithSources;
    private collectImages;
    /**
     * 供外部插件（qqgm-private）复用：把一条私聊消息（含引用消息）里的图片解析成 data URL。
     * 支持当前消息图片 + session.quote 图片 + 仅带 messageId 时的 get_msg 回查。
     */
    resolveSessionImages(session: any): Promise<string[]>;
    /**
     * 供外部插件（qqgm-private）复用：完整渲染消息正文、卡片/小程序、引用原文与合并转发内容。
     */
    renderSession(session: any): Promise<{
        text: string;
        plain: string;
        quoteText: string;
        quoteWho: string;
        quoteId: string;
        forwardText: string;
        hasImages: boolean;
        hasQuote: boolean;
        hasForwards: boolean;
    }>;
    private platformAllowed;
    private log;
    /** 供指令/调试使用 */
    displayNameFor(session: any, qq: string): Promise<string>;
    clear(): void;
}
