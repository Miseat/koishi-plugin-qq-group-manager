/**
 * 上下文分区（消息池）。
 *
 * 目的：上下文窗口里既有"现在正在聊的"，也有"半小时前聊的另一件事"。
 * 整段按时间顺序塞给模型，既费 token，又容易让模型把旧话题当成当前话题。
 *
 * 做法（全部是本地轻量启发式，不额外调用模型）：
 *   1. 给每条消息打四个标签：时间、话题、语气、类型；
 *   2. 用长期记忆做锚点，把消息分进三个人物/立场/话题池；对不上记忆的进"杂聊"池；
 *   3. 回复时按当前消息的池、话题、语气、字面重合度给候选打分，
 *      只把真正相关的旧消息和最近几条一起交给模型。
 *
 * 该模块是纯函数，方便单测；是否启用由 engine 根据 enableMemory 决定。
 */
import type { ChatRecord } from './state';
export type Tone = 'angry' | 'tease' | 'sad' | 'warm' | 'serious' | 'neutral';
export type MessageType = '提问' | '图片' | '链接' | '转发' | '引用' | '接梗' | '陈述' | '系统';
/** 四类池：0 人物 / 1 立场 / 2 话题 / 3 杂聊 */
export declare const POOL_COUNT = 4;
export declare const POOL_MISC = 3;
export interface MemoryAnchor {
    /** 记忆块正文 */
    text: string;
    category: string;
    /** 在记忆文件里的序号，用于稳定标识 */
    index: number;
}
/** 允许传入原始记忆块（带 `## 时间 · 自动归纳 · 分类` 头）或已解析的锚点 */
export interface AnchorInput {
    text: string;
    category?: string;
    index?: number;
}
export interface MessageTag {
    /** HH:MM */
    time: string;
    /** 今天 / 昨天 / 前天 / 本周 / 更早 */
    band: string;
    /** 展示用话题名（记忆分类或"杂聊"） */
    topic: string;
    /** 精确话题标识：mem:<index> 或 misc */
    topicId: string;
    tone: Tone;
    toneLabel: string;
    type: MessageType;
}
export interface TaggedRecord {
    record: ChatRecord;
    tag: MessageTag;
    pool: number;
}
export interface PoolSet {
    pools: TaggedRecord[][];
    entries: TaggedRecord[];
    counts: number[];
}
export interface SelectOptions {
    /** 额外保留的最近消息条数（保证当前对话不断档） */
    recentKeep?: number;
    /** 按相关性最多再补几条 */
    relevant?: number;
    /** 最终上限 */
    max?: number;
    /** 可选：短期新话题缓存槽只读匹配器（仅在未命中长期记忆旧池时生效） */
    ephemeralMatcher?: (record: ChatRecord) => {
        id: string;
        name: string;
    } | null;
}
export interface SelectedContext {
    records: ChatRecord[];
    tags: Map<string, MessageTag>;
    current: MessageTag;
    /** 给模型的一句话气氛提示 */
    toneHint: string;
    /** 给模型的一句话话题概览 */
    topicLine: string;
    counts: number[];
}
/** 语气打分后取最高；同分按「生气 > 低落 > 友好 > 调侃 > 认真 > 闲聊」优先。 */
export declare function toneOf(text: string): Tone;
export declare function typeOf(record: ChatRecord, tone: Tone): MessageType;
/** 记忆分类 → 池序号；三条记忆池分别对应人物、立场、话题。 */
export declare function poolOfCategory(category: string): number;
interface AnchorMatch {
    anchor: MemoryAnchor;
    score: number;
}
/** 找出与一条消息最贴近的长期记忆；没有就是 null。 */
export declare function matchMemory(text: string, anchors: MemoryAnchor[]): AnchorMatch | null;
/** 给一条消息打标签：时间、话题（记忆锚点优先，其次短期新话题槽）、语气、类型。 */
export declare function tagRecord(record: ChatRecord, anchors: MemoryAnchor[], now: number, ephemeralMatcher?: (record: ChatRecord) => {
    id: string;
    name: string;
} | null): {
    tag: MessageTag;
    pool: number;
};
/** 把整个上下文窗口分进四个池。 */
export declare function buildPools(records: ChatRecord[], anchors: AnchorInput[], now?: number, ephemeralMatcher?: (record: ChatRecord) => {
    id: string;
    name: string;
} | null): PoolSet;
/**
 * 选出这次回复要带的上下文。
 *
 * 规则：最近 recentKeep 条无条件保留（保证接得上当前对话），
 * 其余按「同池 / 同话题 / 同语气 / 字面相似 / 新旧」打分取前 relevant 条，
 * 最后按时间排序。当前消息本身也会出现在结果里，由提示词层过滤。
 */
export declare function selectContext(records: ChatRecord[], anchors: AnchorInput[], current: ChatRecord, now?: number, options?: SelectOptions): SelectedContext;
/** 提示词里的紧凑标签：`[今天][人物关系][调侃][接梗]`（具体时间由消息行首的 [HH:MM] 给出） */
export declare function renderTag(tag: MessageTag): string;
export declare const TONE_HINTS: Record<Tone, string>;
export {};
