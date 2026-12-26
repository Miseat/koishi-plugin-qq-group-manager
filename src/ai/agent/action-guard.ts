/**
 * 防“嘴上执行”护栏（纯 TypeScript，零 Koishi 依赖）。
 *
 * 防止大模型嘴上声称“已记进记忆库 / 已整理记忆 / 已查了记录 / 已联网搜了 / 已撤回 / 已禁言”，
 * 但实际上根本没调用对应工具，或工具返回了 `{ ok: false }` 失败结果。
 */

import type { ToolTraceEntry } from '../tools/types';

export type ActionGuardKind =
  | 'none'
  | 'delete'
  | 'mute'
  | 'unmute'
  | 'kick'
  | 'memory'
  | 'memory_save'
  | 'memory_maintain'
  | 'memory_read'
  | 'web'
  | 'notice'
  | 'extra_admin'
  | 'fun';

export interface UnverifiedClaimResult {
  claimed: boolean;
  actionKind: ActionGuardKind;
  requiredTools: string[];
}

const NEGATION_RE = /(?:没法|无法|不能|没能|未能|还没?|并未|并没有|没|未|不会|暂不|不|别|不要|撤不了|删不了|清不了|发不了|贴不了|戳不了|记不了|存不了|写不了|搜不了|查不了|打不开|不支持|失败|权限不足|没有权限).{0,8}(?:撤回|撤掉|撤了|清掉|清了|清理|删掉|删了|禁言|解禁|踢|整理|归纳|压缩|合并|记[入进下录存]|写[入进]|存[入进]|保存|添[加到]|查|搜|翻|读取|打开|发公告|公告|精华|名片|头衔|贴表情|表情|戳|点赞|记忆)/;

const DELETE_CLAIM_RE = /(?:我这边撤|这就撤|已经?撤回|撤掉了|撤了|一块儿?清了|一起清了|已经?清[理掉]?了|已经?删[除掉]?了|帮你清了|帮你撤了|已经?.{0,14}(?:撤回|撤掉|清掉|清了|删掉|删了)了?)/;
const MUTE_CLAIM_RE = /(?:已经?禁言|禁言了|给他禁了|塞抹布了|关小黑屋了|已经?.{0,10}禁言.{0,8}了?)/;
const UNMUTE_CLAIM_RE = /(?:已经?解禁|解禁了|放出来了|解除禁言了|已经?.{0,10}解除.{0,6}禁言)/;
const KICK_CLAIM_RE = /(?:已经?踢了|踢出去了|已发起踢人审批|已提交踢人审批)/;

// 记忆写入幻觉：严格限定“记/写/存/保存/添加到 + 记忆/记忆库/小本本/档案”，不误伤“我记得你昨天说过”
const MEMORY_SAVE_CLAIM_RE = /(?:已经?.{0,8}(?:帮你?|给你?)?(?:记[入进下录存好完]|写[入进好完]|存[入进好完]|保存|添[加到]|塞[入进]).{0,10}(?:记忆库?|长期记忆|小本本|档案)|(?:记忆库?|长期记忆|小本本|档案)(?:里|中)?(?:已经?|已帮你?|已给你?)(?:记[入进下录存好完]|写[入进好完]|存[入进好完]|保存|加上|录好)了?|已经?记(?:进|入|在)(?:我的)?(?:记忆库?|长期记忆|小本本)(?:里|中)?了?|已经?(?:帮你?|给你?)?存(?:进|入|好)记忆(?:库)?了?|已(?:写入|记录在|记在|存入|存好)记忆(?:库)?)/;

// 记忆维护幻觉：整理 / 归纳 / 压缩 / 合并
const MEMORY_MAINTAIN_CLAIM_RE = /(?:已经?.{0,10}(?:整理|归纳|压缩|合并).{0,8}记忆|已经?.{0,12}记忆.{0,6}(?:整理|归纳|压缩|合并)(?:好|完|完成)?了?|记忆.{0,6}(?:已经?|已帮你|已给你)(?:整理|归纳|压缩|合并)(?:好|完|完成)?了)/;

// 记忆/历史检索幻觉
const MEMORY_READ_CLAIM_RE = /(?:(?:我刚|刚才|刚刚|已经?).{0,6}(?:查了|查过|翻了|翻过|检索了|搜了|查了一下|翻了一下).{0,8}(?:记忆库|长期记忆|聊天记录|历史记录|历史消息)|(?:查|翻|检索|搜)(?:了|过)(?:记忆库|长期记忆|历史记录)(?:里|中)?(?:发现|显示|看到))/;

// 联网/网页读取幻觉
const WEB_CLAIM_RE = /(?:(?:我刚|刚才|刚刚|已经?).{0,6}(?:帮你?|给你?)?(?:联网搜(?:了|过|一下)?|上网搜(?:了|过|一下)?|搜了一下网页|查了一下网页|打开(?:了)?(?:这个|那个)?链接看|点开(?:了)?(?:这个|那个)?链接看|读取了(?:这个|那个)?网页)|(?:打开|点开|读取)(?:了|过)(?:链接|网页)(?:发现|看到|显示))/;

const NOTICE_CLAIM_RE = /(?:已经?.{0,8}发(?:布|出|好|完)?了?.{0,6}群?公告|把群公告发了|群公告.{0,6}已经?发(?:布|出|好|完)了?|公告已发)/;
const EXTRA_ADMIN_CLAIM_RE = /(?:已经?(?:开启|打开|解除|关闭)了?全体禁言|已经?(?:设为|加入|移出|取消)了?精华|已经?.{0,8}(?:改好|修改|清空|设置)了?.{0,8}(?:群名片|群名|头衔))/;
const FUN_CLAIM_RE = /(?:已经?.{0,8}(?:贴好|贴上|贴了|点上).{0,6}表情|已经?(?:帮你?)?戳(?:了|过)|已经?给.{0,8}点(?:了|过|好)赞)/;

/** 判断一条工具执行记录是否真正成功（拦截 ok=true 但业务 JSON 返回 { ok: false } 的情况） */
export function isToolTraceSucceeded(entry: ToolTraceEntry | null | undefined): boolean {
  if (!entry || !entry.ok) return false;
  const snippet = String(entry.resultSnippet || '').trim();
  if (snippet.startsWith('{')) {
    if (/^\{\s*"ok"\s*:\s*false\b/.test(snippet)) return false;
    try {
      const parsed = JSON.parse(snippet);
      if (parsed && typeof parsed === 'object' && parsed.ok === false) return false;
    } catch {
      // truncated JSON; already checked prefix above
    }
  }
  return true;
}

export function detectUnverifiedActionClaim(
  replyText: string,
  traces: ToolTraceEntry[] = [],
): UnverifiedClaimResult {
  const text = String(replyText || '').trim();
  if (!text || text === '<pass/>') return { claimed: false, actionKind: 'none', requiredTools: [] };
  if (NEGATION_RE.test(text)) return { claimed: false, actionKind: 'none', requiredTools: [] };

  const ranTools = new Set(
    (traces || [])
      .filter((t) => isToolTraceSucceeded(t))
      .map((t) => String(t.name || '')),
  );

  const check = (
    matched: boolean,
    actionKind: ActionGuardKind,
    requiredTools: string[],
  ): UnverifiedClaimResult | null => {
    if (!matched) return null;
    if (requiredTools.some((name) => ranTools.has(name))) {
      return { claimed: false, actionKind: 'none', requiredTools: [] };
    }
    return { claimed: true, actionKind, requiredTools };
  };

  return (
    check(EXTRA_ADMIN_CLAIM_RE.test(text), 'extra_admin', ['manage_group_extra'])
    || check(NOTICE_CLAIM_RE.test(text), 'notice', ['send_group_notice'])
    || check(DELETE_CLAIM_RE.test(text), 'delete', ['delete_message'])
    || check(UNMUTE_CLAIM_RE.test(text), 'unmute', ['unmute_member'])
    || check(MUTE_CLAIM_RE.test(text), 'mute', ['mute_member'])
    || check(KICK_CLAIM_RE.test(text), 'kick', ['propose_kick'])
    || check(MEMORY_SAVE_CLAIM_RE.test(text), 'memory_save', ['save_memory'])
    || check(MEMORY_MAINTAIN_CLAIM_RE.test(text), 'memory', ['organize_memory', 'summarize_memory'])
    || check(MEMORY_READ_CLAIM_RE.test(text), 'memory_read', ['search_memory', 'search_history'])
    || check(WEB_CLAIM_RE.test(text), 'web', ['web_search', 'read_webpage'])
    || check(FUN_CLAIM_RE.test(text), 'fun', ['react_message', 'poke_member', 'send_like'])
    || { claimed: false, actionKind: 'none', requiredTools: [] }
  );
}
