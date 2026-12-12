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

export class GroupState {
  records: ChatRecord[] = [];
  /** 自上次"完整考虑"（真正调用了模型）以来累计的消息数 */
  counter = 0;
  lastAttemptAt = 0;
  /** 上次发「冷却中」提示的时间，用于避免 @ 刷屏时反复提示 */
  lastCooldownNoticeAt = 0;
  /** 伪随机加成：随机未命中时累加，命中后归零 */
  randomBoost = 0;
  /** 内存兜底单调序号（当无持久化 seq 返回时使用） */
  nextLocalSeq = 1;
  inFlight = false;
  followup: FollowupState | null = null;
  /** 跨轮对话线程工作记忆（持久化到 qqgm-ai-state.json，每群最多 3 条，TTL 30min） */
  thread: WorkingThreadEntry[] = [];
  /** 最近一次 <pass/> 放弃接话记录（用于检测 60s 内用户追问，驱动对话反思） */
  lastPass: LastPassRecord | null = null;
  seen = new Map<string, number>();

  /** 挤压上下文，返回被挤出的消息（按时间先后）。 */
  trim(window: number): ChatRecord[] {
    const max = Math.max(6, window || 24);
    if (this.records.length <= max) return [];
    return this.records.splice(0, this.records.length - max);
  }

  /** @returns 本次被挤出的消息，供外部做归纳 */
  push(record: ChatRecord, window: number): ChatRecord[] {
    this.records.push(record);
    return this.trim(window);
  }

  /** 估算一条记录进入提示词的大致字符数（用于安全阀） */
  private recordChars(r: ChatRecord): number {
    return String(r.text || '').length
      + String(r.quote?.text || '').length
      + String(r.forwardText || '').length
      + 32;
  }

  /**
   * 双水位块级裁剪（Chunked Eviction）+ 话题/时间自然断点对齐：
   * - 未触达高水位且未超字符安全阀时，绝不裁剪头部，确保前缀缓存连续命中；
   * - 触达高水位时，优先在时间间隔 ≥ gapMs 或 topicId 切换处一次性整块裁出，
   *   保留话题完整度，并把整块送入记忆归纳与溯源。
   */
  pushChunked(record: ChatRecord, options: ChunkedEvictionOptions): ChatRecord[] {
    if (!record.seq || record.seq <= 0) {
      record.seq = this.nextLocalSeq;
      this.nextLocalSeq += 1;
    } else if (record.seq >= this.nextLocalSeq) {
      this.nextLocalSeq = record.seq + 1;
    }
    this.records.push(record);

    const high = Math.max(6, Math.floor(Number(options.highWatermark) || 40));
    const low = Math.max(
      4,
      Math.min(high - 2, Math.floor(Number(options.lowWatermark) || Math.round(high * 0.65))),
    );
    const maxChars = Math.max(0, Math.floor(Number(options.maxChars) || 0));
    const gapMs = Math.max(30_000, Number(options.gapMs) || 5 * 60_000);

    let totalChars = 0;
    if (maxChars > 0) {
      for (const r of this.records) totalChars += this.recordChars(r);
    }

    const overCount = this.records.length > high;
    const overChars = maxChars > 0 && totalChars > maxChars && this.records.length > 6;
    if (!overCount && !overChars) return [];

    // 1. 计算基础裁剪块大小，并在附近 ±4 条内寻找时间断点或话题切换断点
    const minKeep = Math.min(4, this.records.length - 1);
    const baseCut = overCount
      ? Math.max(1, this.records.length - low)
      : Math.max(1, Math.floor(this.records.length * 0.35));
    const searchFrom = Math.max(1, baseCut - 4);
    const searchTo = Math.min(this.records.length - minKeep, baseCut + 4);

    let bestCut = Math.min(this.records.length - minKeep, Math.max(1, baseCut));
    let bestScore = -1;
    for (let i = searchFrom; i <= searchTo; i += 1) {
      const prev = this.records[i - 1];
      const next = this.records[i];
      if (!prev || !next) continue;
      let score = 0;
      const gap = (Number(next.at) || 0) - (Number(prev.at) || 0);
      if (gap >= gapMs) score += 100;
      else if (gap >= 60_000) score += 30;
      if (prev.topicId && next.topicId && prev.topicId !== next.topicId) score += 60;
      // 距离基础切点越近轻微加分，避免一次裁过多或过少
      score -= Math.abs(i - baseCut) * 2;
      if (score > bestScore) {
        bestScore = score;
        bestCut = i;
      }
    }

    const evicted = this.records.splice(0, bestCut);

    // 2. 字符安全阀兜底：若仍超出 maxChars，继续从头部补裁（至少保留最近 4 条）
    if (maxChars > 0) {
      let remainChars = 0;
      for (const r of this.records) remainChars += this.recordChars(r);
      while (remainChars > maxChars && this.records.length > 4) {
        const drop = this.records.shift();
        if (!drop) break;
        remainChars -= this.recordChars(drop);
        evicted.push(drop);
      }
    }
    return evicted;
  }

  /** 写入一条跨轮工作记忆（自动去重、裁剪过期项，最多保留 maxItems 条） */
  pushThreadEntry(entry: WorkingThreadEntry, maxItems = 3): void {
    const summary = String(entry?.summary || '').trim().slice(0, 140);
    if (!summary) return;
    const now = Number(entry.at) || Date.now();
    const expiresAt = Number(entry.expiresAt) || (now + 30 * 60_000);
    const urls = Array.isArray(entry.urls)
      ? Array.from(new Set(entry.urls.map((u) => String(u || '').trim()).filter(Boolean))).slice(0, 2)
      : undefined;
    const clean: WorkingThreadEntry = {
      kind: entry.kind === 'pending' ? 'pending' : 'tool',
      userId: entry.userId ? String(entry.userId) : undefined,
      summary,
      urls: urls?.length ? urls : undefined,
      at: now,
      expiresAt,
    };
    this.thread = this.thread.filter((it) => Number(it.expiresAt) > now && it.summary !== clean.summary);
    this.thread.push(clean);
    if (this.thread.length > maxItems) {
      this.thread = this.thread.slice(-maxItems);
    }
  }

  /** 返回当前未过期的跨轮工作记忆（渲染为紧凑单行提示，放 user 尾部不破坏前缀缓存） */
  activeThreadNotes(now = Date.now(), maxItems = 3): string[] {
    this.thread = this.thread.filter((it) => Number(it.expiresAt) > now);
    return this.thread.slice(-maxItems).map((it) => {
      const tag = it.kind === 'pending' ? '未完事项' : '上轮工具结论';
      const urlPart = it.urls?.length ? `（链接：${it.urls.join(' , ')}）` : '';
      return `${tag}：${it.summary}${urlPart}`;
    });
  }

  /** 事件去重：同一 messageId 15 秒内只处理一次 */
  isDuplicate(key: string, now: number): boolean {
    const previous = this.seen.get(key) ?? 0;
    this.seen.set(key, now);
    if (this.seen.size > 512) {
      const expireBefore = now - 120_000;
      for (const [id, ts] of this.seen) {
        if (ts < expireBefore) this.seen.delete(id);
      }
    }
    return previous > 0 && now - previous < 15_000;
  }
}

export class AiState {
  private groups = new Map<string, GroupState>();

  get(key: string): GroupState {
    let state = this.groups.get(key);
    if (!state) {
      state = new GroupState();
      this.groups.set(key, state);
    }
    return state;
  }

  peek(key: string): GroupState | undefined {
    return this.groups.get(key);
  }

  /** 持久化用：遍历所有会话状态 */
  entries(): Array<[string, GroupState]> {
    return [...this.groups.entries()];
  }

  /** 持久化用：恢复一个会话状态 */
  set(key: string, state: GroupState): void {
    this.groups.set(key, state);
  }

  clear(): void {
    this.groups.clear();
  }
}
