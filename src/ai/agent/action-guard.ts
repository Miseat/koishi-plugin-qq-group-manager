/**
 * 防“嘴上执行”护栏（纯 TypeScript，零 Koishi 依赖）。
 *
 * 防止管理员对话里大模型嘴上声称“已撤回 / 连 nmsl 一块儿清了 / 已禁言”，
 * 但实际上根本没调用 `delete_message` / `mute_member` / `unmute_member` / `propose_kick`。
 */

import type { ToolTraceEntry } from '../tools/types';

export interface UnverifiedClaimResult {
  claimed: boolean;
  actionKind: 'none' | 'delete' | 'mute' | 'unmute' | 'kick' | 'memory';
}

const NEGATION_RE = /(?:没法|无法|不能|没能|未能|没|未|不会|暂不|不|别|不要|撤不了|删不了|清不了|不支持|失败|权限不足).{0,6}(?:撤回|撤掉|撤了|清掉|清了|清理|删掉|删了|禁言|解禁|踢|整理|归纳|压缩)/;
const DELETE_CLAIM_RE = /(?:我这边撤|这就撤|已经?撤回|撤掉了|撤了|一块儿?清了|一起清了|已经?清[理掉]?了|已经?删[除掉]?了|帮你清了|帮你撤了|已经?.{0,14}(?:撤回|撤掉|清掉|清了|删掉|删了)了?)/;
const MUTE_CLAIM_RE = /(?:已经?禁言|禁言了|给他禁了|塞抹布了|关小黑屋了|已经?.{0,10}禁言.{0,8}了?)/;
const UNMUTE_CLAIM_RE = /(?:已经?解禁|解禁了|放出来了|解除禁言了|已经?.{0,10}解除.{0,6}禁言)/;
const KICK_CLAIM_RE = /(?:已经?踢了|踢出去了|已发起踢人审批|已提交踢人审批)/;
const MEMORY_CLAIM_RE = /(?:已经?.{0,10}(?:整理|归纳|压缩|合并).{0,8}记忆|已经?.{0,12}记忆.{0,6}(?:整理|归纳|压缩|合并)(?:好|完|完成)?了?|记忆.{0,6}(?:已经?|已帮你)(?:整理|归纳|压缩|合并)(?:好|完|完成)?了)/;

export function detectUnverifiedActionClaim(
  replyText: string,
  traces: ToolTraceEntry[] = [],
): UnverifiedClaimResult {
  const text = String(replyText || '').trim();
  if (!text || text === '<pass/>') return { claimed: false, actionKind: 'none' };
  if (NEGATION_RE.test(text)) return { claimed: false, actionKind: 'none' };

  const ranTools = new Set(
    (traces || [])
      .filter((t) => t && t.ok)
      .map((t) => String(t.name || '')),
  );

  if (DELETE_CLAIM_RE.test(text) && !ranTools.has('delete_message')) {
    return { claimed: true, actionKind: 'delete' };
  }
  if (UNMUTE_CLAIM_RE.test(text) && !ranTools.has('unmute_member')) {
    return { claimed: true, actionKind: 'unmute' };
  }
  if (MUTE_CLAIM_RE.test(text) && !ranTools.has('mute_member')) {
    return { claimed: true, actionKind: 'mute' };
  }
  if (KICK_CLAIM_RE.test(text) && !ranTools.has('propose_kick')) {
    return { claimed: true, actionKind: 'kick' };
  }
  if (MEMORY_CLAIM_RE.test(text) && !ranTools.has('organize_memory') && !ranTools.has('summarize_memory')) {
    return { claimed: true, actionKind: 'memory' };
  }
  return { claimed: false, actionKind: 'none' };
}
