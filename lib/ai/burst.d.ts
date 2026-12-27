/**
 * 前置多句攒批状态机（Pre-LLM Burst Debounce）与自适应平滑衰减内置 CD。
 *
 * 特点：
 * - 仅针对主动发言；`@机器人` 保持即时快回，并会取消同群 pending 攒批；
 * - 初始静默等待 5s（默认），每次有效打断平滑衰减 `max(2s, current * 0.7)`；
 * - 受总时长硬上限（默认 12s）与额外吸收条数硬上限（默认 5 条）保护，永不卡死；
 * - 纯 TypeScript，零 Koishi 依赖，支持注入时钟与定时器便于单测。
 */
import type { ChatRecord } from './state';
/** 黑盒默认锁定时间限制：硬 TTL 10s，被锁人静默失锁超时 6s（不暴露给 WebUI） */
export declare const DEFAULT_BURST_LOCK_TTL_MS = 10000;
export declare const DEFAULT_BURST_LOCK_IDLE_MS = 6000;
export interface BurstConfig {
    initialWaitMs?: number;
    minWaitMs?: number;
    decayFactor?: number;
    maxTotalWaitMs?: number;
    maxBurstMessages?: number;
    lockMaxDurationMs?: number;
    lockIdleTimeoutMs?: number;
}
export type BurstFlushReason = 'quiet' | 'max-wait' | 'max-messages';
export type BurstLockEvent = 'lock-idle-expired' | 'lock-ttl-expired' | 'relocked';
export interface BurstRelockCandidate {
    lockedUserId: string;
    lockedUserName: string;
    topicId?: string;
    topicName?: string;
    anchorTexts?: string[];
}
export interface BurstFlushPayload {
    groupKey: string;
    session: any;
    record: ChatRecord;
    decision: any;
    traceId: string;
    lockedUserId: string;
    lockedUserName: string;
    topicId: string;
    topicName: string;
    burstCount: number;
    totalWaitMs: number;
    flushReason: BurstFlushReason;
}
export interface BurstStartParams {
    groupKey: string;
    session: any;
    record: ChatRecord;
    decision: any;
    traceId: string;
    lockedUserId: string;
    lockedUserName: string;
    topicId: string;
    topicName: string;
    anchorTexts: string[];
}
export interface BurstCoordinatorOptions {
    now?: () => number;
    setTimeoutFn?: (fn: () => void, ms: number) => any;
    clearTimeoutFn?: (handle: any) => void;
}
export type BurstIncomingResult = {
    action: 'none';
} | {
    action: 'ignored';
    reason: string;
    lockEvent?: BurstLockEvent;
    lockedUserId?: string;
} | {
    action: 'extended';
    reason: string;
    nextWaitMs: number;
    currentWaitMs: number;
    burstMessages: number;
    lockEvent?: BurstLockEvent;
    lockedUserId?: string;
} | {
    action: 'flushed';
    reason: BurstFlushReason;
    burstMessages: number;
    lockEvent?: BurstLockEvent;
    lockedUserId?: string;
};
export interface BurstCancelResult {
    cancelled: boolean;
    reason: string;
    burstMessages: number;
    waitedMs: number;
}
export declare class BurstCoordinator {
    private readonly now;
    private readonly setTimer;
    private readonly clearTimer;
    private readonly pendings;
    constructor(options?: BurstCoordinatorOptions);
    has(groupKey: string): boolean;
    peek(groupKey: string): {
        startedAt: number;
        currentWaitMs: number;
        burstMessages: number;
        lockedUserId: string;
        lockedUserName: string;
        lockedAt: number;
        topicId: string;
        topicName: string;
    } | null;
    private clearTimers;
    private flush;
    start(params: BurstStartParams, config: BurstConfig, onFlush: (payload: BurstFlushPayload) => void): {
        initialWaitMs: number;
        maxTotalWaitMs: number;
    };
    onIncoming(groupKey: string, input: {
        record: ChatRecord;
        session: any;
        recordTopicId: string;
        relock?: () => BurstRelockCandidate | null;
    }): BurstIncomingResult;
    cancel(groupKey: string, reason?: string): BurstCancelResult;
    dispose(): void;
}
