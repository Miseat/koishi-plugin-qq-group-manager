/**
 * 消息渲染：把 Koishi/OneBot 的 session 变成"人或模型都能读懂"的一行文本。
 *
 * 旧实现直接用 `content.replace(/<[^>]+>/g, ' ')`，等于把 @、图片、表情、卡片、
 * 引用全部抹掉——模型因此不知道"谁在叫谁"，也看不到被回复的原文。
 * 这里按元素逐项渲染，并单独抽出图片引用供视觉模型使用。
 */
export type NameResolver = (qq: string) => Promise<string>;
export interface RenderedImage {
    url: string;
    ref: string;
    sticker: boolean;
}
export interface RenderedQuote {
    userId: string;
    name: string;
    text: string;
    /** 被引用消息里的图片（用于“引用一张图再 @ bot”的场景） */
    images: RenderedImage[];
    /** 被引用消息的 messageId，拿不到图片时可用于 get_msg */
    id: string;
}
/** 合并转发：只保留 id 和摘要，正文由引擎按需向 OneBot 拉取 */
export interface RenderedForward {
    id: string;
    summary: string;
}
export interface RenderedMessage {
    /** 已渲染的正文（含 @名字 / [图片] 等占位） */
    text: string;
    /** 本条消息自带的图片（不含引用里的） */
    images: RenderedImage[];
    /** 引用（被回复）的那条消息 */
    quote?: RenderedQuote;
    /** 本条消息里的合并转发（可再拉取子消息内容） */
    forwards: RenderedForward[];
    /** 正文里点名到的 QQ 号（不含 bot 自己） */
    mentions: string[];
    /** 本条消息是否 @ 了 bot（与 session.content 的格式无关） */
    atBot: boolean;
    /** 纯文本，用于关键词/记忆匹配 */
    plain: string;
    /** 是否是纯图片/表情消息 */
    visualOnly: boolean;
}
/**
 * 解析 QQ 卡片 / 小程序 / 分享链接（JSON / XML / share 元素），
 * 提取来源、标题、简介与可访问 URL，避免一刀切丢弃为 `[卡片消息]`。
 */
export declare function parseCardPayload(raw: string, fallbackAttrs?: Record<string, string>): string;
declare function truncate(value: string, max: number): string;
declare function stripTags(content: string): string;
/**
 * 渲染一条消息。
 * - @ 会解析成群名片（`@你` 表示 @bot）
 * - 图片/表情/卡片/转发/语音都有占位
 * - 引用消息（被回复的那条）单独返回，由提示词层决定怎么用
 */
export declare function renderMessage(session: any, resolveName: NameResolver, options?: {
    selfId?: string;
    quoteMaxChars?: number;
}): Promise<RenderedMessage>;
export { truncate, stripTags };
