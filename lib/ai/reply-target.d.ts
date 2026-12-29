/**
 * 模型输出里的「回复目标」解析（纯函数，便于单测）。
 *
 * 约定：模型要回复某条历史消息时，输出
 *   <reply to="#3">正文</reply>
 * 索引只在本轮提示词里有效；不写标签时默认回复当前消息。
 *
 * 这里只做解析与目标校验，不负责发送。校验失败一律回退当前消息，
 * 避免模型编造索引导致引用到不存在的消息。
 */
import type { ChatRecord } from './state';
export interface ParsedReply {
    /** 去掉 <reply> 包装后的正文 */
    text: string;
    /** 模型指定的消息索引；没指定时为 undefined */
    index?: number;
    /** 是否出现了 <reply> 标签（即使索引非法也算显式指定） */
    explicit: boolean;
}
/**
 * 解析模型输出。
 *
 * 兼容：
 * - <reply to="#3">正文</reply>
 * - <reply to='3'>正文
 * - <reply to=3>正文</reply>
 */
export declare function parseReplyTarget(raw: string): ParsedReply;
export interface ResolvedReply {
    /** 最终要引用的消息；校验失败时是当前消息 */
    record: ChatRecord;
    /** 模型是否显式指定了索引 */
    explicit: boolean;
    /** 指定的目标是否有效 */
    valid: boolean;
    reason: 'implicit-current' | 'explicit' | 'unknown-index' | 'self' | 'command';
}
/** 用本轮索引表校验模型指定的目标；非法目标回退当前消息。 */
export declare function resolveReplyTarget(indexMap: Map<number, ChatRecord>, current: ChatRecord, index?: number): ResolvedReply;
export type QuoteReplyMode = 'smart' | 'always' | 'never' | 'random';
export interface QuoteDecisionInput {
    mode: QuoteReplyMode;
    replyText: string;
    records: ChatRecord[];
    current: ChatRecord;
    /** 模型显式指定并已通过校验的历史/当前消息（若有） */
    explicitRecord?: ChatRecord | null;
    viaTool?: boolean;
    lockedUserId?: string;
    mention?: boolean;
    /** 本轮实际送入视觉模型的真图片消息 ID 列表（排除 sticker 表情包） */
    visionImageRecordIds?: string[];
}
export type QuoteDecisionReason = 'explicit' | 'never' | 'random-defer' | 'always-best-match' | 'always-current' | 'smart-noise-skip' | 'smart-cross-msg' | 'smart-question-match' | 'smart-disambiguate' | 'smart-vision-photo' | 'smart-explicit-rerouted' | 'smart-adjacent-plain' | 'smart-low-relevance' | 'smart-no-candidate';
export interface QuoteDecision {
    shouldQuote: boolean;
    target?: ChatRecord;
    quoteId: string;
    reason: QuoteDecisionReason;
    score: number;
}
/**
 * 决策最终是否挂引用框以及具体引用哪一条消息。
 *
 * 优先级：模型显式指定（非纯表情包/噪音） > 内容与看图相关性本地打分决策（0 额外 Token、0 额外延迟）。
 */
export declare function decideQuoteTarget(input: QuoteDecisionInput): QuoteDecision;
