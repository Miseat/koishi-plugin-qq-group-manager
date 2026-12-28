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
import { tokenizeForMatch } from './memory';
import { isTopicNoise } from './topic-cache';

export interface ParsedReply {
  /** 去掉 <reply> 包装后的正文 */
  text: string;
  /** 模型指定的消息索引；没指定时为 undefined */
  index?: number;
  /** 是否出现了 <reply> 标签（即使索引非法也算显式指定） */
  explicit: boolean;
}

const REPLY_RE = /<reply\s+to\s*=\s*["'“”]?#?(\d+)["'“”]?\s*>([\s\S]*?)(?:<\/reply\s*>|$)/i;

/**
 * 解析模型输出。
 *
 * 兼容：
 * - <reply to="#3">正文</reply>
 * - <reply to='3'>正文
 * - <reply to=3>正文</reply>
 */
export function parseReplyTarget(raw: string): ParsedReply {
  const value = String(raw || '');
  const match = REPLY_RE.exec(value);
  if (!match) return { text: value.trim(), explicit: false };

  const index = Number(match[1]);
  let text = String(match[2] || '').trim();
  if (!text) {
    // 标签里没正文时，把标签外的内容当作正文，避免整条消息丢失
    const before = value.slice(0, match.index).trim();
    const after = value.slice(match.index + match[0].length).trim();
    text = [before, after].filter(Boolean).join(' ').trim();
  }

  return {
    text,
    index: Number.isFinite(index) && index > 0 ? Math.floor(index) : undefined,
    explicit: true,
  };
}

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
export function resolveReplyTarget(
  indexMap: Map<number, ChatRecord>,
  current: ChatRecord,
  index?: number,
): ResolvedReply {
  if (!index) {
    return { record: current, explicit: false, valid: true, reason: 'implicit-current' };
  }
  const record = indexMap.get(index);
  if (!record) {
    return { record: current, explicit: true, valid: false, reason: 'unknown-index' };
  }
  if (record.self) {
    return { record: current, explicit: true, valid: false, reason: 'self' };
  }
  if (record.command) {
    return { record: current, explicit: true, valid: false, reason: 'command' };
  }
  return { record, explicit: true, valid: true, reason: 'explicit' };
}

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

export type QuoteDecisionReason =
  | 'explicit'
  | 'never'
  | 'random-defer'
  | 'always-best-match'
  | 'always-current'
  | 'smart-noise-skip'
  | 'smart-cross-msg'
  | 'smart-question-match'
  | 'smart-disambiguate'
  | 'smart-vision-photo'
  | 'smart-explicit-rerouted'
  | 'smart-adjacent-plain'
  | 'smart-low-relevance'
  | 'smart-no-candidate';

export interface QuoteDecision {
  shouldQuote: boolean;
  target?: ChatRecord;
  quoteId: string;
  reason: QuoteDecisionReason;
  score: number;
}

const QUESTION_RE = /[?？]|吗[！!。.~～]?$|怎么|为啥|为什么|多少|几点|哪里|哪儿|推荐|求问|请问|啥时候|有没有/;
const MEDIA_REF_RE = /图|照片|截图|链接|帖子|视频|上面/;
const AT_TAG_RE = /<at\s+qq\s*=\s*["']?(\d{4,15})["']?\s*\/?>/gi;
const GENERIC_NAMES = new Set(['群友', '用户', '成员', '未知', '机器人', 'bot', 'admin', '管理员']);

// 高频中文虚词与水词：避免仅因“确实/哈哈/这个”字面撞车而误引无关消息
const QUOTE_STOP_WORDS = [
  '哈哈哈', '哈哈', '呵呵', '嘻嘻', '笑死我了', '笑死', '确实', '好的', '好吧', '可以', '行吧',
  '一下', '什么', '怎么', '就是', '这个', '那个', '不是', '没有', '感觉', '觉得', '其实', '应该',
  '还是', '这样', '那样', '真的', '有点', '大家', '我们', '你们', '他们', '她们', '自己', '现在',
  '已经', '所以', '但是', '不过', '因为', '如果', '然后', '可能', '比较', '非常', '特别', '一直',
  '还有', '知道', '时候', '东西', '事情', '问题', '今天', '明天', '昨天', '这么', '那么', '有点儿',
  '也是', '都是', '就是', '我也', '我也觉得', '太离谱', '离谱',
];
const QUOTE_STOP_SET = new Set(QUOTE_STOP_WORDS);

function isRealMessageId(id: string | undefined): boolean {
  const s = String(id || '').trim();
  return Boolean(s && !s.startsWith('local-') && !s.startsWith('self-'));
}

function stripNoiseForMatch(raw: string): string {
  let text = String(raw || '')
    .replace(/<at\b[^>]*\/?>/gi, ' ')
    .replace(/@[^\s@]+/g, ' ')
    .replace(/\[(?:图片|表情|语音|视频|动画表情)\]/g, ' ')
    .toLowerCase();
  for (const w of QUOTE_STOP_WORDS) {
    if (w.length >= 2) text = text.split(w).join(' ');
  }
  return text.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function extractKeywords(cleaned: string): string[] {
  const matches = cleaned.match(/[a-z0-9]{2,16}|[\u4e00-\u9fff]{2,6}/gi) || [];
  const unique = new Set<string>();
  for (const m of matches) {
    const k = m.toLowerCase();
    if (k.length < 2 || QUOTE_STOP_SET.has(k)) continue;
    unique.add(k);
  }
  return [...unique];
}

function extractAtUsers(text: string): Set<string> {
  const users = new Set<string>();
  AT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AT_TAG_RE.exec(String(text || ''))) !== null) {
    if (match[1]) users.add(match[1]);
  }
  return users;
}

const STICKER_COMMENT_RE = /表情包|贴纸|动图|斗图|这表情/;
const SINGLE_CHAR_STOP_SET = new Set(
  '我你他她它的是不了在有和就都也这那去来吗嘛呢吧啊哦嗯呀哈很太还又才要会能想说看人个上下来里好大一小多长少给让把被跟对向往从到为着过得地之其与或而但如因为所若虽没别刚正再先最更很真挺啥咋哪谁干弄搞做点些儿只没'.split(''),
);

function hasSharedContentChar(a: string, b: string): boolean {
  const charsA = new Set(
    (String(a || '').match(/[\u4e00-\u9fff]/g) || []).filter((ch) => !SINGLE_CHAR_STOP_SET.has(ch)),
  );
  if (!charsA.size) return false;
  const charsB = String(b || '').match(/[\u4e00-\u9fff]/g) || [];
  for (const ch of charsB) {
    if (charsA.has(ch)) return true;
  }
  return false;
}

function hasRealPhoto(cand: ChatRecord): boolean {
  if (Array.isArray(cand.images) && cand.images.length > 0) {
    return cand.images.some((img) => img && img.sticker !== true);
  }
  return String(cand.text || '').includes('[图片]');
}

function isStickerOrNoiseMessage(cand: ChatRecord): boolean {
  return isTopicNoise(cand)
    && !hasRealPhoto(cand)
    && !cand.quote?.text
    && !cand.forwardText;
}

function mentionsStickerItself(replyText: string): boolean {
  return STICKER_COMMENT_RE.test(String(replyText || ''));
}

interface ScoredCandidate {
  record: ChatRecord;
  noise: boolean;
  realPhoto: boolean;
  isVisionTarget: boolean;
  lexScore: number;
  refBonus: number;
  recencyBonus: number;
  contentScore: number;
  totalScore: number;
}

/**
 * 决策最终是否挂引用框以及具体引用哪一条消息。
 *
 * 优先级：模型显式指定（非纯表情包/噪音） > 内容与看图相关性本地打分决策（0 额外 Token、0 额外延迟）。
 */
export function decideQuoteTarget(input: QuoteDecisionInput): QuoteDecision {
  const mode: QuoteReplyMode = input.mode || 'smart';
  let reroutedFromExplicitUserId = '';

  // 1. 模型显式指定且目标有真实消息 ID 时优先采用；若指向纯表情包/噪音且未点评表情包本身，则拦截并自动回溯实质句
  if (
    input.explicitRecord
    && !input.explicitRecord.self
    && !input.explicitRecord.command
    && isRealMessageId(input.explicitRecord.id)
  ) {
    if (!isStickerOrNoiseMessage(input.explicitRecord) || mentionsStickerItself(input.replyText)) {
      return {
        shouldQuote: true,
        target: input.explicitRecord,
        quoteId: String(input.explicitRecord.id),
        reason: 'explicit',
        score: 1,
      };
    }
    reroutedFromExplicitUserId = String(input.explicitRecord.userId || '');
  }

  if (mode === 'never') {
    return { shouldQuote: false, quoteId: '', reason: 'never', score: 0 };
  }
  if (mode === 'random') {
    return { shouldQuote: false, quoteId: '', reason: 'random-defer', score: 0 };
  }

  // 2. 收集最近 12 条有效候选消息（排除机器人自己、指令与伪 ID）
  const deduped: ChatRecord[] = [];
  const seenIds = new Set<string>();
  for (const r of [...(input.records || []), input.current]) {
    if (!r || r.self || r.command) continue;
    const id = String(r.id || '').trim();
    if (!isRealMessageId(id) || seenIds.has(id)) continue;
    seenIds.add(id);
    deduped.push(r);
  }
  const candidates = deduped.slice(-12);

  if (!candidates.length) {
    if (mode === 'always' && isRealMessageId(input.current?.id)) {
      return {
        shouldQuote: true,
        target: input.current,
        quoteId: String(input.current.id),
        reason: 'always-current',
        score: 0,
      };
    }
    return { shouldQuote: false, quoteId: '', reason: 'smart-no-candidate', score: 0 };
  }

  // 3. 逐条计算内容相关性得分
  const rawReply = String(input.replyText || '');
  const cleanReply = stripNoiseForMatch(rawReply);
  const replyTokens = tokenizeForMatch(cleanReply);
  const replyLower = rawReply.toLowerCase();
  const atUsers = extractAtUsers(rawReply);
  const visionSet = new Set(
    (input.visionImageRecordIds || [])
      .map((x) => String(x || '').trim())
      .filter(Boolean),
  );
  const currentAt = Number(input.current?.at) || 0;
  const currentUserId = String(input.current?.userId || '').trim();
  const currentIsNoise = Boolean(input.current && isStickerOrNoiseMessage(input.current));
  let immediateSameUserId = '';
  if (currentIsNoise && currentUserId) {
    const curId = String(input.current?.id || '').trim();
    for (let i = candidates.length - 1, checked = 0; i >= 0 && checked < 3; i -= 1) {
      const c = candidates[i];
      if (!c || String(c.id || '').trim() === curId) continue;
      checked += 1;
      if (isStickerOrNoiseMessage(c)) continue;
      if (String(c.userId || '').trim() !== currentUserId) continue;
      const cAt = Number(c.at) || 0;
      if (currentAt <= 0 || cAt <= 0 || (currentAt - cAt) <= 30_000) {
        immediateSameUserId = String(c.id || '').trim();
      }
      break;
    }
  }

  const scored: ScoredCandidate[] = candidates.map((cand, idx) => {
    const rawCand = [cand.text, cand.quote?.text, cand.forwardText?.slice(0, 160)]
      .filter(Boolean)
      .join(' ');
    const cleanCand = stripNoiseForMatch(rawCand);
    const candTokens = tokenizeForMatch(cleanCand);
    const candKeywords = extractKeywords(cleanCand);
    const realPhoto = hasRealPhoto(cand);
    const noise = isStickerOrNoiseMessage(cand);
    const isVisionTarget = !noise && realPhoto && visionSet.has(String(cand.id || '').trim());
    const uid = String(cand.userId || '').trim();
    const isQ = QUESTION_RE.test(String(cand.text || ''));
    const isImmediateSameUser = Boolean(immediateSameUserId && String(cand.id || '').trim() === immediateSameUserId);

    let inter = 0;
    for (const tok of replyTokens) {
      if (candTokens.has(tok)) inter += 1;
    }
    const overlap = inter > 0
      ? inter / Math.max(1, Math.min(replyTokens.size, candTokens.size))
      : 0;
    const confidence = Math.min(1, inter / 2);
    let kwBonus = 0;
    for (const kw of candKeywords) {
      if (cleanReply.includes(kw)) {
        kwBonus += 0.18;
        if (kwBonus >= 0.30) {
          kwBonus = 0.30;
          break;
        }
      }
    }
    // 中文问句常用较短实词切入（如“周末去哪玩”→“周末天气好去爬山”），完整短语未命中时按共享词元补轻量加成
    if (kwBonus === 0 && !noise && inter >= 1 && isQ) {
      kwBonus = Math.min(0.18, inter * 0.10);
    }
    // 中文陈述短句被虚词/连词包夹核心实词（如“智齿长得不好还是要拔牙”→“拔牙这事躲不过…”）时按共享二元组补轻量加成
    if (kwBonus === 0 && !noise && inter >= 1 && rawReply.trim().length >= 12) {
      kwBonus = Math.min(0.22, inter * 0.18);
    }
    // 单字实义词兜底（如“牙不痛嘛”→“牙咋了”），避免因二元组交集为 0 跨人跳引旧消息
    if (kwBonus === 0 && !noise && inter === 0 && (isImmediateSameUser || isQ) && hasSharedContentChar(cleanCand, cleanReply)) {
      kwBonus = 0.16;
    }
    let lexScore = Math.min(1, overlap * confidence + kwBonus);
    // 中文单核心实词实质回复补强（避免“智齿长得不好还是要拔牙”→“拔牙这事躲不过…”被低重合误杀）
    if (!noise && kwBonus >= 0.18 && rawReply.trim().length >= 12) {
      lexScore = Math.min(1, Math.max(lexScore, kwBonus + 0.14));
    }

    let refBonus = 0;
    if (uid && atUsers.has(uid)) refBonus += 0.35;
    const nick = String(cand.name || '').trim();
    if (nick.length >= 2 && !GENERIC_NAMES.has(nick.toLowerCase()) && replyLower.includes(nick.toLowerCase())) {
      refBonus += 0.25;
    }
    if (isQ && rawReply.trim().length >= 6) refBonus += 0.10;
    const hasMediaOrQuote = realPhoto
      || Boolean(cand.quote?.text)
      || Boolean(cand.forwardText);
    if (hasMediaOrQuote && MEDIA_REF_RE.test(rawReply)) refBonus += 0.10;
    if (isVisionTarget && rawReply.trim().length >= 6) refBonus += 0.42;
    if (isImmediateSameUser) refBonus += 0.22;
    if (reroutedFromExplicitUserId && !noise && uid && uid === reroutedFromExplicitUserId) refBonus += 0.16;
    if (input.lockedUserId && uid && uid === String(input.lockedUserId)) refBonus += 0.05;

    const distFromEnd = candidates.length - 1 - idx;
    const recencyBonus = Math.max(0, 0.08 - distFromEnd * 0.012);

    let contentScore = lexScore * 0.85 + refBonus;
    let totalScore: number;
    if (noise) {
      contentScore *= 0.15;
      totalScore = (contentScore + recencyBonus) * 0.15;
    } else {
      const candAt = Number(cand.at) || 0;
      if (currentAt > 0 && candAt > 0 && (currentAt - candAt) >= 120_000 && uid !== currentUserId) {
        contentScore *= (currentIsNoise && immediateSameUserId) ? 0.65 : 0.85;
      }
      totalScore = contentScore + recencyBonus;
    }

    return { record: cand, noise, realPhoto, isVisionTarget, lexScore, refBonus, recencyBonus, contentScore, totalScore };
  });

  // 挑出最高分候选
  let bestIdx = 0;
  for (let i = 1; i < scored.length; i += 1) {
    if (scored[i].totalScore > scored[bestIdx].totalScore) {
      bestIdx = i;
    } else if (scored[i].totalScore === scored[bestIdx].totalScore && !scored[i].noise && scored[bestIdx].noise) {
      bestIdx = i;
    }
  }
  const best = scored[bestIdx];
  const latest = scored[scored.length - 1];

  // 4. always 模式：一定引用，但优先引用相关性最高的非噪音消息
  if (mode === 'always') {
    if (!best.noise && best.contentScore >= 0.20) {
      return {
        shouldQuote: true,
        target: best.record,
        quoteId: String(best.record.id),
        reason: 'always-best-match',
        score: Number(best.contentScore.toFixed(3)),
      };
    }
    if (!latest.noise) {
      return {
        shouldQuote: true,
        target: latest.record,
        quoteId: String(latest.record.id),
        reason: 'always-current',
        score: Number(latest.contentScore.toFixed(3)),
      };
    }
    // 最新一句是纯噪音时，往前找最多 3 条内的非噪音消息
    for (let i = scored.length - 2; i >= Math.max(0, scored.length - 4); i -= 1) {
      if (!scored[i].noise) {
        return {
          shouldQuote: true,
          target: scored[i].record,
          quoteId: String(scored[i].record.id),
          reason: 'always-best-match',
          score: Number(scored[i].contentScore.toFixed(3)),
        };
      }
    }
    return {
      shouldQuote: true,
      target: latest.record,
      quoteId: String(latest.record.id),
      reason: 'always-current',
      score: Number(latest.contentScore.toFixed(3)),
    };
  }

  // 5. smart 模式：宁缺毋滥，贴近真人习惯
  if (best.noise) {
    return { shouldQuote: false, quoteId: '', reason: 'smart-low-relevance', score: Number(best.contentScore.toFixed(3)) };
  }

  const isLatest = best.record.id === latest.record.id;
  const intervening = scored.slice(bestIdx + 1);
  const hasOtherSpeakerAfter = intervening.some((c) => String(c.record.userId || '') !== String(best.record.userId || ''));
  const latestIsNoise = latest.noise;
  const recentSpeakers = new Set(
    scored.slice(-5).map((c) => String(c.record.userId || '')).filter(Boolean),
  ).size;
  const isQuestion = QUESTION_RE.test(String(best.record.text || ''));
  const alreadyAtTarget = atUsers.has(String(best.record.userId || ''));

  // 5a. 看图回答：精准引用本轮送入视觉模型的原图
  if (best.isVisionTarget && rawReply.trim().length >= 6 && !alreadyAtTarget) {
    return {
      shouldQuote: true,
      target: best.record,
      quoteId: String(best.record.id),
      reason: 'smart-vision-photo',
      score: Number(best.contentScore.toFixed(3)),
    };
  }

  // 5b. 拦截了模型对纯表情包/噪音的显式引用：若回溯到实质句则改引实质句，否则不挂引用
  if (reroutedFromExplicitUserId) {
    if (
      best.contentScore >= 0.18
      || (String(best.record.userId || '') === reroutedFromExplicitUserId && rawReply.trim().length >= 8 && best.contentScore >= 0.12)
    ) {
      return {
        shouldQuote: true,
        target: best.record,
        quoteId: String(best.record.id),
        reason: 'smart-explicit-rerouted',
        score: Number(best.contentScore.toFixed(3)),
      };
    }
    return {
      shouldQuote: false,
      target: best.record,
      quoteId: '',
      reason: 'smart-low-relevance',
      score: Number(best.contentScore.toFixed(3)),
    };
  }

  if (!isLatest) {
    if (latestIsNoise && (best.contentScore >= 0.22 || (isQuestion && best.contentScore >= 0.16))) {
      return {
        shouldQuote: true,
        target: best.record,
        quoteId: String(best.record.id),
        reason: 'smart-noise-skip',
        score: Number(best.contentScore.toFixed(3)),
      };
    }
    if ((hasOtherSpeakerAfter || intervening.length >= 2) && (best.contentScore >= 0.25 || ((isQuestion || best.refBonus >= 0.25) && best.contentScore >= 0.18))) {
      return {
        shouldQuote: true,
        target: best.record,
        quoteId: String(best.record.id),
        reason: 'smart-cross-msg',
        score: Number(best.contentScore.toFixed(3)),
      };
    }
    if (isQuestion && best.contentScore >= 0.28 && best.contentScore >= latest.contentScore + 0.15) {
      return {
        shouldQuote: true,
        target: best.record,
        quoteId: String(best.record.id),
        reason: 'smart-question-match',
        score: Number(best.contentScore.toFixed(3)),
      };
    }
    return {
      shouldQuote: false,
      target: best.record,
      quoteId: '',
      reason: 'smart-adjacent-plain',
      score: Number(best.contentScore.toFixed(3)),
    };
  }

  // best 就是最新一条消息
  if (alreadyAtTarget) {
    return {
      shouldQuote: false,
      target: best.record,
      quoteId: '',
      reason: 'smart-adjacent-plain',
      score: Number(best.contentScore.toFixed(3)),
    };
  }
  if (recentSpeakers <= 1) {
    return {
      shouldQuote: false,
      target: best.record,
      quoteId: '',
      reason: 'smart-adjacent-plain',
      score: Number(best.contentScore.toFixed(3)),
    };
  }
  if (best.contentScore >= 0.26 || (isQuestion && best.contentScore >= 0.20)) {
    return {
      shouldQuote: true,
      target: best.record,
      quoteId: String(best.record.id),
      reason: 'smart-disambiguate',
      score: Number(best.contentScore.toFixed(3)),
    };
  }
  return {
    shouldQuote: false,
    target: best.record,
    quoteId: '',
    reason: 'smart-low-relevance',
    score: Number(best.contentScore.toFixed(3)),
  };
}
