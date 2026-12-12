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
      maxTokens: 200,
      model: input.model,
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
