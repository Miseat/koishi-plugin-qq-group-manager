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
import { memoryBlockBody, memoryBlockCategory } from './learn';
import { tokenizeForMatch } from './memory';
import { truncate } from '../core/text';

export type Tone = 'angry' | 'tease' | 'sad' | 'warm' | 'serious' | 'neutral';

export type MessageType = '提问' | '图片' | '链接' | '转发' | '引用' | '接梗' | '陈述' | '系统';

/** 四类池：0 人物 / 1 立场 / 2 话题 / 3 杂聊 */
export const POOL_COUNT = 4;
export const POOL_MISC = 3;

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
  ephemeralMatcher?: (record: ChatRecord) => { id: string; name: string } | null;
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

const TONE_LABEL: Record<Tone, string> = {
  angry: '生气',
  tease: '调侃',
  sad: '低落',
  warm: '友好',
  serious: '认真',
  neutral: '闲聊',
};

const TONE_HINT: Record<Tone, string> = {
  angry: '字面语气偏冲/发火（仅供参考：若结合上下文是熟人互损或玩梗就顺着玩梗接；若真在发火再短句直接回应，别说教）。',
  tease: '字面语气偏调侃/玩梗（仅供参考：结合上下文区分是在接梗、反讽还是认真追问，顺着真实语境接）。',
  sad: '字面情绪偏低落（仅供参考：结合上下文确认确在倾诉时先共情安慰，别说教；若在自嘲玩梗则轻松接）。',
  warm: '字面气氛偏友好（仅供参考：结合上下文自然接一句，不过度热情）。',
  serious: '字面像认真提问（仅供参考：结合上下文确在求助就直接给结论或步骤；若在反讽/玩梗则顺着语境接）。',
  neutral: '常规闲聊（结合最近多轮上下文自行理解真实话题、对象关系与语气，别生硬扯旧话题）。',
};

const ANGRY_RE = /(傻逼|煞笔|沙比|妈的|他妈|你妈|滚|草泥马|cnm|nmsl|去死|烦死|气死|恶心|脑残|弱智|智障|畜生|闭嘴|别叫|有病|服了|无语|逆天)/i;
const SAD_RE = /(难受|emo|心累|累死|好累|崩溃|抑郁|想哭|哭了|呜呜|唉|叹气|破防|不开心|失落|委屈)/i;
const WARM_RE = /(谢谢|感谢|辛苦|喜欢|爱你|可爱|贴贴|抱抱|亲亲|么么|晚安|早安|加油|厉害|牛啊|好棒)/i;
const TEASE_RE = /(笑死|哈哈|hhh|233|乐死|绷不住|难绷|就这|典|孝|急了|破防|离谱|抽象|逆天|牛|6{2,}|[?？]{2,}|行吧|差不多得了|你猜|不会吧)/i;
const SERIOUS_RE = /(请问|求助|帮忙|问一下|想问|怎么|为什么|为啥|如何|是否|能否|可以吗|行吗|有没有|求个|教我|解释一下)/i;
const QUESTION_RE = /([?？]|吗|呢|怎么|为什么|为啥|如何|是否|能否|可以吗|行吗|有没有|多少|哪个|哪里|谁)/;
const URL_RE = /(https?:\/\/|www\.[^\s]+)/i;

const SH_OFFSET = 8 * 60 * 60 * 1000;

interface DayParts {
  key: number;
  time: string;
}

function dayParts(ts: number): DayParts {
  const d = new Date(ts + SH_OFFSET);
  const key = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return { key, time: `${hh}:${mm}` };
}

function bandOf(ts: number, now: number): string {
  const then = dayParts(ts).key;
  const today = dayParts(now).key;
  const diff = Math.round((today - then) / 86400_000);
  if (diff <= 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff === 2) return '前天';
  if (diff < 7) return '本周';
  return '更早';
}

/** 语气打分后取最高；同分按「生气 > 低落 > 友好 > 调侃 > 认真 > 闲聊」优先。 */
export function toneOf(text: string): Tone {
  const value = String(text || '');
  if (!value.trim()) return 'neutral';
  if (ANGRY_RE.test(value)) return 'angry';
  if (SAD_RE.test(value)) return 'sad';
  if (WARM_RE.test(value)) return 'warm';
  if (TEASE_RE.test(value)) return 'tease';
  if (SERIOUS_RE.test(value)) return 'serious';
  if (QUESTION_RE.test(value) && value.trim().length >= 6) return 'serious';
  return 'neutral';
}

export function typeOf(record: ChatRecord, tone: Tone): MessageType {
  if (record.command) return '系统';
  const text = String(record.text || '').trim();
  if (record.forwardText) return '转发';
  if (record.images?.length && !text) return '图片';
  if (URL_RE.test(text)) return '链接';
  if (record.quote?.text) return '引用';
  if (tone === 'tease') return '接梗';
  if (QUESTION_RE.test(text)) return '提问';
  return '陈述';
}

/** 记忆分类 → 池序号；三条记忆池分别对应人物、立场、话题。 */
export function poolOfCategory(category: string): number {
  if (category === '人物关系') return 0;
  if (category === '偏好立场') return 1;
  return 2;
}

function normalizeAnchors(blocks: AnchorInput[]): MemoryAnchor[] {
  return (blocks || [])
    .map((block, i) => {
      const raw = String(block?.text || '');
      const body = memoryBlockBody(raw).trim();
      if (!body) return null;
      return {
        text: body,
        category: block?.category || memoryBlockCategory(raw),
        index: Number.isFinite(block?.index as number) ? Number(block?.index) : i,
      };
    })
    .filter(Boolean) as MemoryAnchor[];
}

interface AnchorMatch {
  anchor: MemoryAnchor;
  score: number;
}

/** 找出与一条消息最贴近的长期记忆；没有就是 null。 */
export function matchMemory(text: string, anchors: MemoryAnchor[]): AnchorMatch | null {
  if (!anchors.length) return null;
  const queryTokens = tokenizeForMatch(text);
  if (queryTokens.size < 2) return null;
  const denominator = Math.max(1, Math.min(queryTokens.size, 24));
  let best: AnchorMatch | null = null;
  for (const anchor of anchors) {
    const tokens = tokenizeForMatch(`${anchor.category} ${anchor.text}`);
    let hits = 0;
    for (const token of tokens) if (queryTokens.has(token)) hits += 1;
    // 至少命中两个二元组，避免「的/了」这类碎片误判
    if (hits < 2) continue;
    const score = hits / denominator;
    if (score < 0.14) continue;
    if (!best || score > best.score) best = { anchor, score };
  }
  return best;
}

/** 给一条消息打标签：时间、话题（记忆锚点优先，其次短期新话题槽）、语气、类型。 */
export function tagRecord(
  record: ChatRecord,
  anchors: MemoryAnchor[],
  now: number,
  ephemeralMatcher?: (record: ChatRecord) => { id: string; name: string } | null,
): { tag: MessageTag; pool: number } {
  const text = String(record.text || '');
  const tone = toneOf(text);
  const type = typeOf(record, tone);
  const parts = dayParts(Number(record.at) || now);
  const matched = matchMemory(text, anchors);
  const ephemeral = !matched && typeof ephemeralMatcher === 'function'
    ? ephemeralMatcher(record)
    : null;
  const topic = matched ? matched.anchor.category : (ephemeral ? ephemeral.name : '杂聊');
  const topicId = matched ? `mem:${matched.anchor.index}` : (ephemeral ? ephemeral.id : 'misc');
  const pool = matched ? poolOfCategory(matched.anchor.category) : POOL_MISC;
  return {
    pool,
    tag: {
      time: parts.time,
      band: bandOf(Number(record.at) || now, now),
      topic,
      topicId,
      tone,
      toneLabel: TONE_LABEL[tone],
      type,
    },
  };
}

/** 把整个上下文窗口分进四个池。 */
export function buildPools(
  records: ChatRecord[],
  anchors: AnchorInput[],
  now = Date.now(),
  ephemeralMatcher?: (record: ChatRecord) => { id: string; name: string } | null,
): PoolSet {
  const pools: TaggedRecord[][] = Array.from({ length: POOL_COUNT }, () => []);
  const entries: TaggedRecord[] = [];
  const list = normalizeAnchors(anchors);
  for (const record of records || []) {
    if (!record) continue;
    const { tag, pool } = tagRecord(record, list, now, ephemeralMatcher);
    const entry = { record, tag, pool };
    pools[pool].push(entry);
    entries.push(entry);
  }
  return { pools, entries, counts: pools.map((pool) => pool.length) };
}

function similarity(a: string, b: string): number {
  const ta = tokenizeForMatch(a);
  const tb = tokenizeForMatch(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const token of ta) if (tb.has(token)) inter += 1;
  return inter / Math.max(1, Math.min(ta.size, tb.size));
}

function scoreEntry(current: TaggedRecord, entry: TaggedRecord, order: number, total: number): number {
  let score = 0;
  if (entry.pool !== POOL_MISC) {
    if (entry.pool === current.pool) score += 3;
    if (entry.tag.topicId === current.tag.topicId) score += 5;
    else if (entry.tag.topic === current.tag.topic) score += 2;
  } else {
    if (entry.pool === current.pool) score += 1;
    // 短期新话题槽（ephemeral:*）命中同槽同样加分聚合
    if (entry.tag.topicId !== 'misc' && entry.tag.topicId === current.tag.topicId) score += 5;
  }
  if (entry.tag.tone === current.tag.tone && current.tag.tone !== 'neutral') score += 2;
  if (entry.tag.type === current.tag.type) score += 1;
  // 当前在提问时，优先带上有回答价值的问答/引用
  if (current.tag.type === '提问' && (entry.tag.type === '提问' || entry.tag.type === '引用')) score += 1;
  score += similarity(current.record.text, entry.record.text) * 8;
  if (entry.record.self) score += 0.5;
  // 越新越靠前；最近 8 条额外加分
  const age = total - order;
  if (age <= 8) score += (9 - age) * 0.6;
  return score;
}

/**
 * 选出这次回复要带的上下文。
 *
 * 规则：最近 recentKeep 条无条件保留（保证接得上当前对话），
 * 其余按「同池 / 同话题 / 同语气 / 字面相似 / 新旧」打分取前 relevant 条，
 * 最后按时间排序。当前消息本身也会出现在结果里，由提示词层过滤。
 */
export function selectContext(
  records: ChatRecord[],
  anchors: AnchorInput[],
  current: ChatRecord,
  now = Date.now(),
  options: SelectOptions = {},
): SelectedContext {
  const max = Math.max(2, options.max ?? 16);
  const recentKeep = Math.max(1, Math.min(options.recentKeep ?? 6, max - 1));
  const relevant = Math.max(0, options.relevant ?? 8);
  const poolSet = buildPools(records, anchors, now, options.ephemeralMatcher);
  const currentEntry = poolSet.entries.find((entry) => entry.record === current)
    || poolSet.entries[poolSet.entries.length - 1]
    || { record: current, tag: tagRecord(current, normalizeAnchors(anchors), now, options.ephemeralMatcher).tag, pool: POOL_MISC };

  const total = poolSet.entries.length;
  const currentIndex = poolSet.entries.findIndex((entry) => entry.record === current);
  const history = currentIndex >= 0 ? poolSet.entries.slice(0, currentIndex) : poolSet.entries;
  const keep = new Set<TaggedRecord>();
  // 最近 recentKeep 条历史无条件保留；当前消息单独保留
  for (let i = Math.max(0, history.length - recentKeep); i < history.length; i += 1) keep.add(history[i]);
  keep.add(currentEntry);

  const scored = poolSet.entries
    .map((entry, order) => ({ entry, score: scoreEntry(currentEntry, entry, order, total) }))
    .filter((item) => !keep.has(item.entry))
    .sort((a, b) => b.score - a.score);

  for (const item of scored) {
    if (keep.size >= Math.min(max, recentKeep + 1 + relevant)) break;
    if (item.score <= 0) continue;
    keep.add(item.entry);
  }

  const chosen = [...keep].sort((a, b) => Number(a.record.at) - Number(b.record.at));
  const tags = new Map<string, MessageTag>();
  for (const entry of chosen) tags.set(String(entry.record.id), entry.tag);

  const topicCounts = new Map<string, number>();
  for (const entry of chosen) {
    if (entry.tag.topic === '杂聊') continue;
    topicCounts.set(entry.tag.topic, (topicCounts.get(entry.tag.topic) || 0) + 1);
  }
  const topTopics = [...topicCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([topic, count]) => `${topic}(${count})`);

  return {
    records: chosen.map((entry) => entry.record),
    tags,
    current: currentEntry.tag,
    toneHint: TONE_HINT[currentEntry.tag.tone] || TONE_HINT.neutral,
    topicLine: topTopics.length ? `最近在聊：${topTopics.join('、')}。` : '最近没有明显的话题聚集。',
    counts: poolSet.counts,
  };
}

/** 提示词里的紧凑标签：`[今天][人物关系][调侃][接梗]`（具体时间由消息行首的 [HH:MM] 给出） */
export function renderTag(tag: MessageTag): string {
  const topic = truncate(String(tag.topic || '杂聊'), 10);
  return `[${tag.band}][${topic}][${tag.toneLabel}][${tag.type}]`;
}

export const TONE_HINTS = TONE_HINT;
