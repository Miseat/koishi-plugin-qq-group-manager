/**
 * QQ 群互动、信息查询、扩展群管 AI 工具集 + 受控 <at> 渲染解析。
 *
 * 设计要点：
 * - 娱乐互动（react_message / poke_member / send_like）受「娱乐设置」开关控制，并内置防刷屏冷却；
 * - 信息查询（find_group_member / query_group_info）面向全员只读开放；
 * - 群管写操作（send_group_notice / manage_group_extra）仅面向群主/管理员/插件主人开放；
 * - 聚合精简：低频查询与扩展群管分别聚合成 2 个结构化工具，控制总工具数，避免稀释模型注意力。
 */
import type { ToolDefinition } from './types';
export interface FunCooldownState {
    checkAndMark(key: string, cooldownMs: number, now?: number): {
        ok: boolean;
        waitSec?: number;
    };
}
export declare function createFunCooldownState(): FunCooldownState;
export interface QqToolsOptions {
    session: any;
    groupId: string;
    /** 当前发言人是否为群主/管理员/插件主人 */
    isAdmin: boolean;
    /** 「娱乐设置」中是否启用群娱乐互动工具（贴表情/戳一戳/点赞） */
    enableFunInteraction: boolean;
    /** 娱乐互动冷却毫秒数（默认 15000ms） */
    funCooldownMs?: number;
    /** 冷却状态实例（跨请求共享） */
    cooldown?: FunCooldownState;
    /** 是否处于演练模式 */
    dryRun?: boolean;
    /** 获取默认目标消息 ID（优先引用消息，否则当前消息） */
    defaultMessageId?: string;
}
/**
 * 构建全员只读信息查询工具（查群成员 + 聚合查群信息）。
 */
export declare function createQqReadTools(opts: Pick<QqToolsOptions, 'session' | 'groupId'>): ToolDefinition[];
/**
 * 构建群娱乐互动工具（受「娱乐设置」开关控制）：贴表情、戳一戳、点赞。
 */
export declare function createQqFunTools(opts: Pick<QqToolsOptions, 'session' | 'groupId' | 'enableFunInteraction' | 'funCooldownMs' | 'cooldown' | 'defaultMessageId'>): ToolDefinition[];
/**
 * 构建扩展群管写操作工具（仅群主/管理员/插件主人）：发群公告 + 聚合扩展群管。
 */
export declare function createQqAdminExtraTools(opts: Pick<QqToolsOptions, 'session' | 'groupId' | 'isAdmin' | 'dryRun'>): ToolDefinition[];
export type ReplySegment = {
    type: 'text';
    text: string;
} | {
    type: 'at';
    id: string;
};
/**
 * 将正文中的合法 `<at .../>` 替换为纯字母数字占位符，防止外部风格插件的
 * `<[^>]+>` 或 Markdown `[*_~`]` 过滤误删 `@` 标签。
 */
export declare function protectAtTags(text: string): {
    masked: string;
    tokens: Map<string, string>;
};
/** 还原 `protectAtTags` 替换的 `<at .../>` 占位符。 */
export declare function restoreAtTags(text: string, tokens: Map<string, string>): string;
export interface SendMessageToolOptions {
    /** 是否允许 @全体成员（仅管理员对话） */
    allowAtAll: boolean;
    /** 单轮最多允许调用次数（默认 3） */
    maxCalls?: number;
    /** 连发时第 2 条起的最小间隔（毫秒，默认 900；测试可传 0） */
    pauseMs?: number;
    /** 是否作为主发言路径（开启后标记为 terminal 终结型工具，纯 send_message 轮次 0 额外往返） */
    preferToolMode?: boolean;
    /** 实际发送回调（负责过滤、写上下文并调用 host.sendReply） */
    deliver: (payload: {
        text: string;
        quoteId?: string;
        allowAtAll: boolean;
    }) => Promise<{
        ok: boolean;
        sentText?: string;
        error?: string;
    }>;
}
export interface SendMessageToolHandle {
    tool: ToolDefinition;
    getSentCount: () => number;
    getSentTexts: () => string[];
}
/**
 * 构建 `send_message` 发消息工具：
 * 允许模型在需要拆分视角、连续补充、分别回复不同消息或结构化艾特群友时主动发送消息。
 */
export declare function createSendMessageTool(opts: SendMessageToolOptions): SendMessageToolHandle;
/**
 * 将 AI 回复中的受控 `<at qq="123456"/>` / `<at all/>` 标签拆分为可渲染片段。
 * 非管理员场景自动剥离 `@all`，防止提示词注入触发全体艾特。
 */
export declare function parseAtSegments(text: string, options?: {
    allowAtAll?: boolean;
}): ReplySegment[];
