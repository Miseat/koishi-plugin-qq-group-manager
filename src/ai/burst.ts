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
import { shouldExtendBurst } from './topic-cache';

/** 黑盒默认锁定时间限制：硬 TTL 10s，被锁人静默失锁超时 6s（不暴露给 WebUI） */
export const DEFAULT_BURST_LOCK_TTL_MS = 10_000;
export const DEFAULT_BURST_LOCK_IDLE_MS = 6_000;

export interface BurstConfig {
  initialWaitMs?: number;
  minWaitMs?: number;
  decayFactor?: number;
  maxTotalWaitMs?: number;
  maxBurstMessages?: number;
  lockMaxDurationMs?: number;
  lockIdleTimeoutMs?: number;
}

interface NormalizedBurstConfig {
  initialWaitMs: number;
  minWaitMs: number;
  decayFactor: number;
  maxTotalWaitMs: number;
  maxBurstMessages: number;
  lockMaxDurationMs: number;
  lockIdleTimeoutMs: number;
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

interface PendingBurst {
  groupKey: string;
  startedAt: number;
  lastEventAt: number;
  currentWaitMs: number;
  burstMessages: number;
  latestSession: any;
  latestRecord: ChatRecord;
  decision: any;
  traceId: string;
  lockedUserId: string;
  lockedUserName: string;
  topicId: string;
  topicName: string;
  anchorTexts: string[];
  lockedAt: number;
  lockedUserLastActiveAt: number;
  config: NormalizedBurstConfig;
  quietTimer: any;
  maxTimer: any;
  onFlush: (payload: BurstFlushPayload) => void;
}

export type BurstIncomingResult =
  | { action: 'none' }
  | { action: 'ignored'; reason: string; lockEvent?: BurstLockEvent; lockedUserId?: string }
  | {
    action: 'extended';
    reason: string;
    nextWaitMs: number;
    currentWaitMs: number;
    burstMessages: number;
    lockEvent?: BurstLockEvent;
    lockedUserId?: string;
  }
  | {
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

function normalizeConfig(raw: BurstConfig = {}): NormalizedBurstConfig {
  const minWaitMs = Math.max(500, Number(raw.minWaitMs ?? 2000));
  const initialWaitMs = Math.max(minWaitMs, Number(raw.initialWaitMs ?? 5000));
  const maxTotalWaitMs = Math.max(initialWaitMs, Number(raw.maxTotalWaitMs ?? 12000));
  const factorNum = Number(raw.decayFactor ?? 0.7);
  const decayFactor = Math.max(0.3, Math.min(0.95, Number.isFinite(factorNum) ? factorNum : 0.7));
  const maxBurstMessages = Math.max(1, Math.floor(Number(raw.maxBurstMessages ?? 5)));
  const lockMaxDurationMs = Math.max(1000, Number(raw.lockMaxDurationMs ?? DEFAULT_BURST_LOCK_TTL_MS));
  const lockIdleTimeoutMs = Math.max(
    1000,
    Math.min(lockMaxDurationMs, Number(raw.lockIdleTimeoutMs ?? DEFAULT_BURST_LOCK_IDLE_MS)),
  );
  return {
    initialWaitMs,
    minWaitMs,
    decayFactor,
    maxTotalWaitMs,
    maxBurstMessages,
    lockMaxDurationMs,
    lockIdleTimeoutMs,
  };
}

export class BurstCoordinator {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => any;
  private readonly clearTimer: (handle: any) => void;
  private readonly pendings = new Map<string, PendingBurst>();

  constructor(options: BurstCoordinatorOptions = {}) {
    this.now = options.now || (() => Date.now());
    this.setTimer = options.setTimeoutFn || ((fn, ms) => {
      const handle = setTimeout(fn, ms);
      if (handle && typeof handle.unref === 'function') handle.unref();
      return handle;
    });
    this.clearTimer = options.clearTimeoutFn || ((handle) => {
      if (handle != null) clearTimeout(handle);
    });
  }

  has(groupKey: string): boolean {
    return this.pendings.has(groupKey);
  }

  peek(groupKey: string): {
    startedAt: number;
    currentWaitMs: number;
    burstMessages: number;
    lockedUserId: string;
    lockedUserName: string;
    lockedAt: number;
    topicId: string;
    topicName: string;
  } | null {
    const p = this.pendings.get(groupKey);
    if (!p) return null;
    return {
      startedAt: p.startedAt,
      currentWaitMs: p.currentWaitMs,
      burstMessages: p.burstMessages,
      lockedUserId: p.lockedUserId,
      lockedUserName: p.lockedUserName,
      lockedAt: p.lockedAt,
      topicId: p.topicId,
      topicName: p.topicName,
    };
  }

  private clearTimers(pending: PendingBurst): void {
    if (pending.quietTimer != null) {
      this.clearTimer(pending.quietTimer);
      pending.quietTimer = null;
    }
    if (pending.maxTimer != null) {
      this.clearTimer(pending.maxTimer);
      pending.maxTimer = null;
    }
  }

  private flush(groupKey: string, reason: BurstFlushReason): void {
    const pending = this.pendings.get(groupKey);
    if (!pending) return;
    this.pendings.delete(groupKey);
    this.clearTimers(pending);
    const now = this.now();
    const totalWaitMs = Math.max(0, now - pending.startedAt);
    const lockExpired = Boolean(pending.lockedUserId) && (
      (pending.lockedAt > 0 && (now - pending.lockedAt) >= pending.config.lockMaxDurationMs)
      || (now - pending.lockedUserLastActiveAt) >= pending.config.lockIdleTimeoutMs
    );
    pending.onFlush({
      groupKey: pending.groupKey,
      session: pending.latestSession,
      record: pending.latestRecord,
      decision: pending.decision,
      traceId: pending.traceId,
      lockedUserId: lockExpired ? '' : pending.lockedUserId,
      lockedUserName: lockExpired ? '' : pending.lockedUserName,
      topicId: pending.topicId,
      topicName: pending.topicName,
      burstCount: pending.burstMessages,
      totalWaitMs,
      flushReason: reason,
    });
  }

  start(
    params: BurstStartParams,
    config: BurstConfig,
    onFlush: (payload: BurstFlushPayload) => void,
  ): { initialWaitMs: number; maxTotalWaitMs: number } {
    const { groupKey } = params;
    const prev = this.pendings.get(groupKey);
    if (prev) {
      this.clearTimers(prev);
      this.pendings.delete(groupKey);
    }

    const cfg = normalizeConfig(config);
    const now = this.now();
    const pending: PendingBurst = {
      groupKey,
      startedAt: now,
      lastEventAt: now,
      currentWaitMs: cfg.initialWaitMs,
      burstMessages: 0,
      latestSession: params.session,
      latestRecord: params.record,
      decision: params.decision,
      traceId: params.traceId,
      lockedUserId: params.lockedUserId,
      lockedUserName: params.lockedUserName,
      topicId: params.topicId,
      topicName: params.topicName,
      anchorTexts: [...(params.anchorTexts || [])].slice(-6),
      lockedAt: params.lockedUserId ? now : 0,
      lockedUserLastActiveAt: now,
      config: cfg,
      quietTimer: null,
      maxTimer: null,
      onFlush,
    };

    pending.quietTimer = this.setTimer(() => this.flush(groupKey, 'quiet'), cfg.initialWaitMs);
    pending.maxTimer = this.setTimer(() => this.flush(groupKey, 'max-wait'), cfg.maxTotalWaitMs);
    this.pendings.set(groupKey, pending);
    return { initialWaitMs: cfg.initialWaitMs, maxTotalWaitMs: cfg.maxTotalWaitMs };
  }

  onIncoming(
    groupKey: string,
    input: {
      record: ChatRecord;
      session: any;
      recordTopicId: string;
      relock?: () => BurstRelockCandidate | null;
    },
  ): BurstIncomingResult {
    const pending = this.pendings.get(groupKey);
    if (!pending) return { action: 'none' };

    const now = this.now();
    let lockEvent: BurstLockEvent | undefined;

    if (pending.lockedUserId) {
      // 1) 硬 TTL：到期强制释锁，不再重锁，加速收口
      if (pending.lockedAt > 0 && (now - pending.lockedAt) >= pending.config.lockMaxDurationMs) {
        pending.lockedUserId = '';
        pending.lockedUserName = '';
        pending.lockedAt = 0;
        lockEvent = 'lock-ttl-expired';
      } else if ((now - pending.lockedUserLastActiveAt) >= pending.config.lockIdleTimeoutMs) {
        // 2) 静默失锁：尝试基于最新连续活跃段平滑改锁，否则释锁自然收口
        const prevLockedUserId = pending.lockedUserId;
        pending.lockedUserId = '';
        pending.lockedUserName = '';
        pending.lockedAt = 0;
        lockEvent = 'lock-idle-expired';
        if (input.relock && (now - pending.startedAt) < pending.config.maxTotalWaitMs) {
          const next = input.relock();
          if (next && next.lockedUserId && next.lockedUserId !== prevLockedUserId) {
            pending.lockedUserId = next.lockedUserId;
            pending.lockedUserName = next.lockedUserName || next.lockedUserId;
            pending.lockedAt = now;
            pending.lockedUserLastActiveAt = now;
            if (next.topicId && next.topicId !== 'misc') {
              pending.topicId = next.topicId;
              if (next.topicName) pending.topicName = next.topicName;
            }
            if (Array.isArray(next.anchorTexts) && next.anchorTexts.length) {
              const merged = [...pending.anchorTexts, ...next.anchorTexts.map((t) => String(t || '').trim()).filter(Boolean)];
              pending.anchorTexts = merged.slice(-6);
            }
            lockEvent = 'relocked';
          }
        }
      }
    }

    const check = shouldExtendBurst({
      record: input.record,
      lockedUserId: pending.lockedUserId,
      topicId: pending.topicId,
      recordTopicId: input.recordTopicId,
      anchorTexts: pending.anchorTexts,
    });
    if (!check.extend) {
      return {
        action: 'ignored',
        reason: check.reason,
        ...(lockEvent ? { lockEvent } : {}),
        lockedUserId: pending.lockedUserId,
      };
    }

    pending.burstMessages += 1;
    pending.lastEventAt = now;
    if (pending.lockedUserId && String(input.record.userId || '') === pending.lockedUserId) {
      pending.lockedUserLastActiveAt = now;
    }
    pending.latestRecord = input.record;
    pending.latestSession = input.session;
    if (input.record.text?.trim()) {
      pending.anchorTexts.push(input.record.text.trim());
      if (pending.anchorTexts.length > 6) {
        pending.anchorTexts.splice(0, pending.anchorTexts.length - 6);
      }
    }

    const elapsed = Math.max(0, now - pending.startedAt);
    if (pending.burstMessages >= pending.config.maxBurstMessages) {
      const count = pending.burstMessages;
      const currentLockedUserId = pending.lockedUserId;
      this.flush(groupKey, 'max-messages');
      return {
        action: 'flushed',
        reason: 'max-messages',
        burstMessages: count,
        ...(lockEvent ? { lockEvent } : {}),
        lockedUserId: currentLockedUserId,
      };
    }
    if (elapsed >= pending.config.maxTotalWaitMs) {
      const count = pending.burstMessages;
      const currentLockedUserId = pending.lockedUserId;
      this.flush(groupKey, 'max-wait');
      return {
        action: 'flushed',
        reason: 'max-wait',
        burstMessages: count,
        ...(lockEvent ? { lockEvent } : {}),
        lockedUserId: currentLockedUserId,
      };
    }

    pending.currentWaitMs = Math.max(
      pending.config.minWaitMs,
      Math.round(pending.currentWaitMs * pending.config.decayFactor),
    );
    const delay = Math.max(50, Math.min(pending.currentWaitMs, pending.config.maxTotalWaitMs - elapsed));
    if (pending.quietTimer != null) this.clearTimer(pending.quietTimer);
    pending.quietTimer = this.setTimer(() => this.flush(groupKey, 'quiet'), delay);

    return {
      action: 'extended',
      reason: check.reason,
      nextWaitMs: delay,
      currentWaitMs: pending.currentWaitMs,
      burstMessages: pending.burstMessages,
      ...(lockEvent ? { lockEvent } : {}),
      lockedUserId: pending.lockedUserId,
    };
  }

  cancel(groupKey: string, reason = 'cancelled'): BurstCancelResult {
    const pending = this.pendings.get(groupKey);
    if (!pending) {
      return { cancelled: false, reason, burstMessages: 0, waitedMs: 0 };
    }
    this.pendings.delete(groupKey);
    this.clearTimers(pending);
    return {
      cancelled: true,
      reason,
      burstMessages: pending.burstMessages,
      waitedMs: Math.max(0, this.now() - pending.startedAt),
    };
  }

  dispose(): void {
    for (const pending of this.pendings.values()) {
      this.clearTimers(pending);
    }
    this.pendings.clear();
  }
}
