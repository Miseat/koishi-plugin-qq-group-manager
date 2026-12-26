/**
 * 短期新话题缓存池（Ephemeral Topic Slots）与目标锁定 / 打断判定。
 *
 * 设计约束：
 * - 纯 TypeScript，零 Koishi 依赖，0 额外 LLM 成本；
 * - 两层话题池严格单向隔离：命中长期记忆旧池的消息不进入本缓存池；
 *   长期记忆系统只能通过 `exportReadyClusters` 只读消费活跃簇，绝不反写或修改槽位。
 */
import type { ChatRecord } from './state';
export interface EphemeralTopicSlot {
    id: string;
    name: string;
    keywords: Set<string>;
    records: ChatRecord[];
    userIds: Set<string>;
    createdAt: number;
    lastActiveAt: number;
    /** 仅记录已被自动记忆只读消费的条数进度，不删除也不改写槽内数据 */
    consumedCount: number;
}
export interface EphemeralTopicCacheOptions {
    maxSlots?: number;
    ttlMs?: number;
    maxRecordsPerSlot?: number;
    maxKeywordsPerSlot?: number;
}
export interface IngestOptions {
    matchedMemory?: boolean;
    maxSlots?: number;
    ttlMs?: number;
}
export interface IngestResult {
    slotId: string | null;
    slotName: string;
    created: boolean;
    isNoise: boolean;
}
export interface ExportedTopicCluster {
    slotId: string;
    name: string;
    records: ChatRecord[];
}
/** 过滤不适合新开话题槽的噪声消息（指令、机器人发言、纯表情/图、极短语气词）。 */
export declare function isTopicNoise(record: ChatRecord | null | undefined): boolean;
/** 基于字符二元组的轻量文本相似度（交集 / 较短集合大小）。 */
export declare function textSimilarity(a: string, b: string): number;
export declare class EphemeralTopicCache {
    private readonly defaultMaxSlots;
    private readonly defaultTtlMs;
    private readonly maxRecordsPerSlot;
    private readonly maxKeywordsPerSlot;
    private readonly groups;
    private readonly recordSlotMap;
    private seq;
    constructor(options?: EphemeralTopicCacheOptions);
    private slotsOf;
    private recordMapOf;
    private bindRecord;
    /** 清理已过期槽位 */
    pruneExpired(groupKey: string, now?: number, ttlMs?: number): number;
    /** 将一条未命中长期记忆的消息归入或新开短期新话题缓存槽。 */
    ingest(groupKey: string, record: ChatRecord, now?: number, opts?: IngestOptions): IngestResult;
    /** 只读查询某条消息所属的新话题槽（先查直接绑定，再做轻量关键词匹配）。 */
    matchSlot(groupKey: string, record: ChatRecord, now?: number, ttlMs?: number): {
        id: string;
        name: string;
    } | null;
    /** 只读列出当前活跃槽位摘要（供调试与测试核验）。 */
    listSlots(groupKey: string, now?: number, ttlMs?: number): Array<{
        id: string;
        name: string;
        count: number;
        lastActiveAt: number;
        consumedCount: number;
        keywords: string[];
    }>;
    /**
     * 单向只读导出达到热度的新话题簇供自动归纳消费。
     * 仅推进 consumedCount 进度，绝不删除或修改槽内消息与关键词。
     */
    exportReadyClusters(groupKey: string, now?: number, opts?: {
        minMessages?: number;
        ttlMs?: number;
    }): ExportedTopicCluster[];
    clear(groupKey?: string): void;
}
export interface BurstTargetInput {
    records: ChatRecord[];
    triggerRecord: ChatRecord;
    topicId: string;
    topicName: string;
    tagTopicOf?: (record: ChatRecord) => string;
    now: number;
    windowMs?: number;
    maxScan?: number;
}
export interface BurstTargetResult {
    lockedUserId: string;
    lockedUserName: string;
    topicId: string;
    topicName: string;
    anchorTexts: string[];
    score: number;
}
/**
 * 触发主动攒批瞬间，回看短窗并结合三项信号锁定主发言人：
 * 1) 发言频次/连发密度；2) 话题相关性；3) 被引用/@ 中心度 + 时间近度。
 */
export declare function selectBurstTarget(input: BurstTargetInput): BurstTargetResult;
export interface ExtendBurstInput {
    record: ChatRecord;
    lockedUserId: string;
    topicId: string;
    recordTopicId: string;
    anchorTexts: string[];
}
export interface ExtendBurstResult {
    extend: boolean;
    reason: string;
}
/** 判定攒批等待期间新到的一条消息是否应续期等待窗口（兼容单人连发与同话题双人对聊）。 */
export declare function shouldExtendBurst(input: ExtendBurstInput): ExtendBurstResult;
