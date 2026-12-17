/**
 * 防“嘴上执行”护栏（纯 TypeScript，零 Koishi 依赖）。
 *
 * 防止管理员对话里大模型嘴上声称“已撤回 / 连 nmsl 一块儿清了 / 已禁言”，
 * 但实际上根本没调用 `delete_message` / `mute_member` / `unmute_member` / `propose_kick`。
 */

import type { ToolTraceEntry } from '../tools/types';

export interface UnverifiedClaimResult {
  claimed: boolean;
  actionKind: 'none' | 'delete' | 'mute' | 'unmute' | 'kick' | 'memory' | 'notice' | 'extra_admin' | 'fun';
}

const NEGATION_RE = /(?:没法|无法|不能|没能|未能|没|未|不会|暂不|不|别|不要|撤不了|删不了|清不了|发不了|贴不了|戳不了|不支持|失败|权限不足).{0,6}(?:撤回|撤掉|撤了|清掉|清了|清理|删掉|删了|禁言|解禁|踢|整理|归纳|压缩|发公告|公告|精华|名片|头衔|贴表情|表情|戳|点赞)/;
const DELETE_CLAIM_RE = /(?:我这边撤|这就撤|已经?撤回|撤掉了|撤了|一块儿?清了|一起清了|已经?清[理掉]?了|已经?删[除掉]?了|帮你清了|帮你撤了|已经?.{0,14}(?:撤回|撤掉|清掉|清了|删掉|删了)了?)/;
const MUTE_CLAIM_RE = /(?:已经?禁言|禁言了|给他禁了|塞抹布了|关小黑屋了|已经?.{0,10}禁言.{0,8}了?)/;
const UNMUTE_CLAIM_RE = /(?:已经?解禁|解禁了|放出来了|解除禁言了|已经?.{0,10}解除.{0,6}禁言)/;
const KICK_CLAIM_RE = /(?:已经?踢了|踢出去了|已发起踢人审批|已提交踢人审批)/;
const MEMORY_CLAIM_RE = /(?:已经?.{0,10}(?:整理|归纳|压缩|合并).{0,8}记忆|已经?.{0,12}记忆.{0,6}(?:整理|归纳|压缩|合并)(?:好|完|完成)?了?|记忆.{0,6}(?:已经?|已帮你)(?:整理|归纳|压缩|合并)(?:好|完|完成)?了)/;
const NOTICE_CLAIM_RE = /(?:已经?.{0,8}发(?:布|出|好|完)?了?.{0,6}群?公告|群公告.{0,6}已经?发(?:布|出|好|完)了?)/;
const EXTRA_ADMIN_CLAIM_RE = /(?:已经?(?:开启|打开|解除|关闭)了?全体禁言|已经?(?:设为|加入|移出|取消)了?精华|已经?.{0,8}(?:改好|修改|清空|设置)了?.{0,8}(?:群名片|群名|头衔))/;
const FUN_CLAIM_RE = /(?:已经?.{0,8}(?:贴好|贴上|贴了|点上).{0,6}表情|已经?帮你?戳了|已经?给.{0,8}点(?:了|过|好)赞)/;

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

  if (EXTRA_ADMIN_CLAIM_RE.test(text)) {
    return ranTools.has('manage_group_extra')
      ? { claimed: false, actionKind: 'none' }
      : { claimed: true, actionKind: 'extra_admin' };
  }
  if (NOTICE_CLAIM_RE.test(text) && !ranTools.has('send_group_notice')) {
    return { claimed: true, actionKind: 'notice' };
  }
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
  if (FUN_CLAIM_RE.test(text) && !ranTools.has('react_message') && !ranTools.has('poke_member') && !ranTools.has('send_like')) {
    return { claimed: true, actionKind: 'fun' };
  }
  return { claimed: false, actionKind: 'none' };
}
