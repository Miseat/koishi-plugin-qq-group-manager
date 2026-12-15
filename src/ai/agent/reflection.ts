/**
 * Agent 异步误判反思模块（纯 TypeScript，零 Koishi 依赖）。
 *
 * 当一条 AI 管控决策被管理员撤销（revoked）或踢人提议被驳回（rejected）时，
 * 异步总结一条精炼的“防误伤边界/群内黑话经验”，供写回记忆库（可随时软失效）。
 * 内置每群每小时限流，避免连续撤销时放大 token 消耗。
 */

import type { ToolChatCaller } from '../tools/types';

export interface ReflectionInput {
  decisionId: string;
  groupId: string;
  userName: string;
  action: string;
  snippet: string;
  originalReason: string;
  revokeReason: string;
  model?: string;
}

export interface ReflectionResult {
  ok: boolean;
  shouldRemember: boolean;
  category: string;
  note: string;
  error?: string;
}

export class ReflectionRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(private readonly maxPerHour = 6) {}

  allow(groupId: string, now = Date.now()): boolean {
    const key = String(groupId || 'global');
    const cutoff = now - 3600_000;
    const list = (this.buckets.get(key) || []).filter((ts) => ts > cutoff);
    if (list.length >= this.maxPerHour) {
      this.buckets.set(key, list);
      return false;
    }
    list.push(now);
    this.buckets.set(key, list);
    return true;
  }
}

function extractJsonObject(raw: string): Record<string, any> | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

export async function reflectOnRevokedDecision(
  caller: ToolChatCaller,
  input: ReflectionInput,
): Promise<ReflectionResult> {
  const system = [
    '你是 QQ 群管 Agent 的复盘反思模块。',
    '刚才有一条 AI 自动管控决策被群管理员撤销或驳回。请分析误判原因，判断是否值得沉淀为一条简短的「群内边界/防误伤经验」。',
    '要求：',
    '- 只输出一个 JSON 对象，不要附加解释：{"shouldRemember": true|false, "category": "群规边界"|"群内黑话"|"防误伤经验", "note": "一句话经验，不超过80字"}',
    '- 如果只是偶发操作失误、没有任何可复用的群内语境经验，返回 shouldRemember: false。',
    '- note 必须客观具体，不得包含攻击性词汇或泄露隐私 QQ 号。',
  ].join('\n');

  const user = [
    `决策编号：${input.decisionId}`,
    `原动作：${input.action}`,
    `原消息片段：${String(input.snippet || '').slice(0, 140) || '（无）'}`,
    `AI 原判理由：${input.originalReason || '（无）'}`,
    `管理员撤销/驳回理由：${input.revokeReason || '管理员手动撤销（未填具体原因）'}`,
  ].join('\n');

  try {
    const res = await caller({
      system,
      user,
      temperature: 0.2,
      maxTokens: 500,
      model: input.model,
      disableThinking: true,
    });
    if (!res.ok || !res.text) {
      return { ok: false, shouldRemember: false, category: '防误伤经验', note: '', error: res.error || 'empty' };
    }
    const parsed = extractJsonObject(res.text);
    if (!parsed) {
      return { ok: false, shouldRemember: false, category: '防误伤经验', note: '', error: 'invalid_json' };
    }
    const note = String(parsed.note || '').trim().slice(0, 100);
    const shouldRemember = Boolean(parsed.shouldRemember) && note.length >= 6;
    const category = String(parsed.category || '防误伤经验').trim().slice(0, 16) || '防误伤经验';
    return { ok: true, shouldRemember, category, note };
  } catch (err: any) {
    return {
      ok: false,
      shouldRemember: false,
      category: '防误伤经验',
      note: '',
      error: String(err?.message || err),
    };
  }
}

export interface DialogueReflectionSignal {
  trigger: 'user_correction' | 'pass_followup';
  userText: string;
  previousBotReply?: string;
  missedText?: string;
}

const CORRECTION_RE = /(不对|不是这个意思|你记错了|记错了|搞错了|说错了|答非所问|理解错了|没问这个|不是问你这个|不是这个|你理解偏了)/;
const PASS_FOLLOWUP_RE = /([?？]|咋不回|怎么不回|说句话|理我|回一下|回答一下|怎么不说话)/;
const PURE_NOISE_RE = /^([哈呵嘿嘻6\s~～!！.。、，,]+|\[(?:图片|表情|动画表情|语音|视频)[^\]]*\]|好的|收到|ok|okk|草|典|绷|笑死|确实|嗯+|哦+)+$/i;

/**
 * 低成本对话反思触发检测（零模型调用，不做每轮自检）：
 * - 仅在明确纠正信号或 <pass/> 后 60s 内同用户追问时触发；
 * - 正常闲聊、纯表情、无人反驳的回答一律不触发。
 */
export function detectDialogueReflectionSignal(params: {
  text: string;
  userId: string;
  mention?: boolean;
  followup?: boolean;
  quotedBotReply?: string;
  lastBotReply?: string;
  lastPass?: { userId: string; text: string; at: number } | null;
  now?: number;
}): DialogueReflectionSignal | null {
  const clean = String(params.text || '').replace(/\[CQ:[^\]]+\]/g, '').trim();
  if (clean.length < 3 || PURE_NOISE_RE.test(clean)) return null;

  const now = Number(params.now) || Date.now();
  // 触发 1：用户纠正信号（引用了 bot 回复，或处于点名/followup 上下文中）
  const directedToBot = Boolean(params.quotedBotReply || params.mention || params.followup);
  if (directedToBot && CORRECTION_RE.test(clean)) {
    const prev = String(params.quotedBotReply || params.lastBotReply || '').trim();
    if (prev) {
      return {
        trigger: 'user_correction',
        userText: clean.slice(0, 160),
        previousBotReply: prev.slice(0, 160),
      };
    }
  }

  // 触发 2：<pass/> 放弃接话后 60 秒内同一用户再次追问
  if (
    params.lastPass
    && params.lastPass.userId
    && params.lastPass.userId === String(params.userId || '')
    && now - Number(params.lastPass.at || 0) <= 60_000
    && (params.mention || PASS_FOLLOWUP_RE.test(clean))
  ) {
    return {
      trigger: 'pass_followup',
      userText: clean.slice(0, 160),
      missedText: String(params.lastPass.text || '').slice(0, 160),
    };
  }

  return null;
}

export interface DialogueReflectionInput {
  groupId: string;
  signal: DialogueReflectionSignal;
  model?: string;
}

export async function reflectOnDialogue(
  caller: ToolChatCaller,
  input: DialogueReflectionInput,
): Promise<ReflectionResult> {
  const system = [
    '你是 QQ 群聊 Agent 的对话纠错反思模块。',
    '刚才机器人的回复被群友明确纠正，或机器人误判放弃了回复（<pass/>）导致对方追问。',
    '请判断是否值得沉淀一条简短的「对话纠错」记忆（带 source=reflection 标记，可随时被管理员撤销）。',
    '要求：',
    '- 只输出一个 JSON 对象，不要附加解释：{"shouldRemember": true|false, "category": "对话纠错", "note": "一句话纠错经验，不超过70字"}',
    '- 只有存在明确的事实纠正、群内术语/指代误解、或明确需要接话的场景模式时才返回 shouldRemember: true。',
    '- 如果只是偶发口误、玩笑拌嘴、没有可复用规律，必须返回 shouldRemember: false（宁缺毋滥，严防记忆自我污染）。',
    '- note 必须客观精炼，不得包含 QQ 号、隐私或情绪化措辞。',
  ].join('\n');

  const user = input.signal.trigger === 'user_correction'
    ? [
        '触发类型：用户纠正',
        `机器人上一句回复：${input.signal.previousBotReply || '（无）'}`,
        `用户纠正发言：${input.signal.userText}`,
      ].join('\n')
    : [
        '触发类型：误跳过后被追问',
        `此前被跳过的消息：${input.signal.missedText || '（无）'}`,
        `用户 60 秒内追问：${input.signal.userText}`,
      ].join('\n');

  try {
    const res = await caller({
      system,
      user,
      temperature: 0.2,
      maxTokens: 500,
      model: input.model,
      disableThinking: true,
    });
    if (!res.ok || !res.text) {
      return { ok: false, shouldRemember: false, category: '对话纠错', note: '', error: res.error || 'empty' };
    }
    const parsed = extractJsonObject(res.text);
    if (!parsed) {
      return { ok: false, shouldRemember: false, category: '对话纠错', note: '', error: 'invalid_json' };
    }
    const note = String(parsed.note || '').trim().slice(0, 90);
    const shouldRemember = Boolean(parsed.shouldRemember) && note.length >= 6;
    const category = String(parsed.category || '对话纠错').trim().slice(0, 16) || '对话纠错';
    return { ok: true, shouldRemember, category, note };
  } catch (err: any) {
    return {
      ok: false,
      shouldRemember: false,
      category: '对话纠错',
      note: '',
      error: String(err?.message || err),
    };
  }
}
