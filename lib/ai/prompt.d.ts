/**
 * 提示词组装（纯函数）。
 *
 * 设计要点（对应旧版的四个病灶）：
 * - 上下文严格按时间顺序，不按关键词重排，不出现"不要回复最后一条"；
 * - 明确「只回应当前消息」，引用与回答永远指向同一条；
 * - 机器人自己的历史发言以「你」出现，前后文能接上；
 * - 记忆只在检索命中时注入，并且明确允许忽略；
 * - 非点名场景允许模型输出 <pass/> 放弃接话（决策与生成合一，不再两次调用）。
 */
import type { ChatRecord } from './state';
import type { MessageTag } from './pools';
export interface PromptInput {
    selfName: string;
    persona: string;
    groupId: string;
    records: ChatRecord[];
    current: ChatRecord;
    mention: boolean;
    followup: boolean;
    allowPass: boolean;
    memories: string[];
    maxReplyChars: number;
    /** 外部插件追加的“说话风格”段（只影响表达方式） */
    styleSections?: string[];
    /** 主插件联网搜索注入的事实段 */
    webSearch?: string;
    /** 是否启用联网搜索（用于提示模型正确理解搜索结果） */
    webSearchEnabled?: boolean;
    /** 是否启用全员只读群信息查询工具（find_group_member / query_group_info） */
    readToolsEnabled?: boolean;
    /** 是否启用群娱乐互动工具（react_message / poke_member / send_like） */
    funToolsEnabled?: boolean;
    /** 是否启用发消息工具（send_message，支持多视角补充与结构化 @） */
    sendMessageEnabled?: boolean;
    /** 是否优先将 send_message 作为主发言路径（主动攒批场景） */
    preferSendMessageTool?: boolean;
    /** 攒批语境摘要（仅主动攒批触发时传入） */
    burstContext?: {
        count: number;
        waitMs: number;
        lockedUserName?: string;
        topicName?: string;
    };
    /** 当前发言人具备管理员/群主/主人权限时，启用对话群管工具 */
    adminToolsEnabled?: boolean;
    /** 是否允许在回复中使用 <at all/>（仅管理员对话允许） */
    allowAtAll?: boolean;
    /** 是否启用 Agentic Memory 自主检索工具（search_memory / search_history / get_user_risk_summary） */
    agenticMemoryEnabled?: boolean;
    /** 消息标签：开启记忆库后由上下文分区生成 */
    tags?: Map<string, MessageTag>;
    /** 当前这条的语气/话题提示（内部使用，不要照抄） */
    toneHint?: string;
    topicLine?: string;
    /** 跨轮对话线程记忆（上一轮查过的链接/工具结论/未完事项），放 user 尾部不破坏前缀缓存 */
    threadNotes?: string[];
}
export declare const PASS_TOKEN = "<pass/>";
export declare const DYNAMIC_STYLE_MARKER = "<!--qqgm:dynamic-->";
export interface RenderRecordOptions {
    /** 本轮提示词里的消息索引（从 1 开始） */
    index?: number;
    /** 是否附带消息 id；自己的发言和系统注记不附带 */
    includeId?: boolean;
}
export declare function renderRecordLine(record: ChatRecord, selfName: string, options?: RenderRecordOptions): string;
export declare function buildSystemPrompt(input: PromptInput): string;
export declare function buildUserPrompt(input: PromptInput): string;
export declare function buildReplyPrompt(input: PromptInput): {
    system: string;
    user: string;
    indexMap: Map<number, ChatRecord>;
};
