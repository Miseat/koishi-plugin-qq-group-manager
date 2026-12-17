/**
 * AI 自动群消息管控引擎（纯 TypeScript，零 Koishi 依赖）。
 *
 * 定位：
 * - 在规则粗筛之后运行：规则已处理的消息绝不二次送审；
 * - 专门捕捉规则漏网的谐音词、变体、拆字、含义相近的广告/引流/骚扰/辱骂，以及夹带白名单词绕过的违规消息；
 * - 复用 `src/ai/tools/loop.ts` 的有界 Tool Calling，由大模型自主调用受控工具：
 *   `no_action` / `warn_member` / `delete_message` / `mute_member` / `propose_kick`；
 * - 踢人永远不直接执行，只通过 `propose_kick` 进入管理员/群主/插件主人审批闭环。
 */

import { runToolLoop } from '../tools/loop';
import type { ToolChatCaller, ToolDefinition } from '../tools/types';
import { hybridLexicalScore } from '../agent/builtin-store';

export type AiModerationMode = 'hybrid' | 'all';

export type ModerationActionKind = 'none' | 'warn' | 'delete' | 'mute' | 'propose_kick';

export interface ModerationBatchItem {
  index: number;
  userId: string;
  userName: string;
  messageId: string;
  text: string;
  recentViolationCount?: number;
  userRiskSummary?: string;
}

export interface AiModerationInput {
  groupId: string;
  userId: string;
  userName: string;
  messageId: string;
  text: string;
  /** 按群微攒批的多条普通消息（编号 1..N）；传入时一次调用批量审核 */
  batchItems?: ModerationBatchItem[];
  bannedWords: string[];
  strongKeywords: string[];
  whitelistKeywords: string[];
  recentContext: string[];
  recentViolationCount: number;
  /** 由结果回灌生成的衰减风险摘要（只认 upheld，防确认偏差） */
  userRiskSummary?: string;
  /** 规则粗筛产生的低分疑似提示（如未达阈值但有部分命中，或因白名单放行） */
  ruleHint?: string;
  /** 按需命中的本群黑话/防误判反思经验（未命中为空，不占常态 token） */
  contextNotes?: string[];
  maxMuteMinutes: number;
  allowDelete: boolean;
  allowKickPropose: boolean;
  dryRun: boolean;
  temperature?: number;
  maxTokens?: number;
  model?: string;
  traceId?: string;
  /** 默认关闭推理模型高思考链，节省后台审核思考 token */
  disableThinking?: boolean;
}

export interface AiModerationDecision {
  ok: boolean;
  handled: boolean;
  action: ModerationActionKind;
  deleteMessage: boolean;
  muteMinutes: number;
  reason: string;
  severity: 'low' | 'medium' | 'high';
  dryRun: boolean;
  /** 批量送审时命中的违规消息 1-based 编号 */
  targetIndex?: number;
  error?: string;
}

const TRIVIAL_RE = /^(?:[哈哈呵嗯哦啊呀哇哦噢好行okOK是的对对对666牛逼草\s.,，。!！?？~～]{1,6})$/i;

/**
 * 规则粗筛未命中后的轻量入审判定：
 * 不做关键词字典拦截——仅过滤空消息与纯无意义短语气词，
 * 其余消息一律交由大模型结合语境与违禁词/白名单语义自行判断。
 */
export function shouldScreenWithAi(params: {
  text: string;
  mode?: AiModerationMode;
  hasRulePartialHit?: boolean;
  whitelistBypassed?: boolean;
  hasLinkOrCard?: boolean;
}): { screen: boolean; reason: string } {
  const text = String(params.text || '').trim();
  if (!text) return { screen: false, reason: 'empty' };
  if (TRIVIAL_RE.test(text)) return { screen: false, reason: 'trivial' };

  if (params.whitelistBypassed) return { screen: true, reason: 'whitelist-bypassed' };
  if (params.hasRulePartialHit) return { screen: true, reason: 'rule-partial-hit' };
  if (params.hasLinkOrCard) return { screen: true, reason: 'link-or-card' };
  return { screen: true, reason: 'semantic-review' };
}

const QUOTED_TERM_RE = /(?:“([^”]{2,18})”|"([^"]{2,18})"|「([^」]{2,18})」|『([^』]{2,18})』|'([^']{2,18})')/g;
const MOD_NOTE_CATEGORY_RE = /(?:反思|误伤|误判|纠错|黑话|梗|戏称|简称|行话|群规|豁免)/i;

export interface ModerationNoteCandidate {
  category?: string;
  label?: string;
  content: string;
  source?: string;
}

/**
 * 本地零成本按需匹配「误判反思 / 群内黑话」记忆：
 * - 优先提取反思/记忆中引号包裹的词条（如 `“粥批”是群内戏称...`），待审消息字面包含即精确命中；
 * - 其次对反思/黑话/群规类条目做中文 Bigram 相似度匹配（>= 0.20）；
 * - 最多返回 2 条、总字数 <= 120 字；日常未命中消息返回空数组（+0 token）。
 */
export function matchModerationContextNotes(
  text: string,
  candidates: ModerationNoteCandidate[],
  options: { maxItems?: number; maxTotalChars?: number } = {},
): string[] {
  const cleanText = String(text || '').trim().toLowerCase();
  if (!cleanText || !Array.isArray(candidates) || !candidates.length) return [];

  const maxItems = Math.max(1, Math.min(3, Number(options.maxItems ?? 2)));
  const maxTotalChars = Math.max(40, Math.min(200, Number(options.maxTotalChars ?? 120)));
  const scored: Array<{ note: string; score: number }> = [];
  const seen = new Set<string>();

  for (const item of candidates) {
    const content = String(item?.content || '').replace(/\s+/g, ' ').trim();
    if (!content || seen.has(content)) continue;
    const meta = `${item?.category || ''} ${item?.label || ''} ${item?.source || ''}`;
    const isRelevantKind = item?.source === 'reflection' || MOD_NOTE_CATEGORY_RE.test(meta) || MOD_NOTE_CATEGORY_RE.test(content);
    if (!isRelevantKind) continue;

    let score = 0;
    QUOTED_TERM_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = QUOTED_TERM_RE.exec(content)) !== null) {
      const term = String(m[1] || m[2] || m[3] || m[4] || m[5] || '').trim().toLowerCase();
      if (term.length >= 2 && cleanText.includes(term)) {
        score = 1.0;
        break;
      }
    }
    if (score < 1.0) {
      const lex = hybridLexicalScore(cleanText, content);
      if (lex >= 0.22) score = lex;
    }
    if (score > 0) {
      seen.add(content);
      scored.push({ note: content, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const out: string[] = [];
  let total = 0;
  for (const item of scored) {
    if (out.length >= maxItems) break;
    const clipped = item.note.length > 64 ? `${item.note.slice(0, 63)}…` : item.note;
    if (total + clipped.length > maxTotalChars && out.length > 0) break;
    out.push(clipped);
    total += clipped.length;
  }
  return out;
}

function buildModerationSystemPrompt(input: AiModerationInput): string {
  const maxMute = Math.max(1, Math.min(1440, Number(input.maxMuteMinutes || 60)));
  return [
    '你是 QQ 群的自动化消息风控审核员。第一层规则已过滤明显字面违禁词；你只负责拦截真正破坏群秩序的违规，不要当“文明礼貌警察”。',
    '',
    '判断红线（拿不准是不是梗或玩笑时遵循“疑罪从无”，一律调用 `no_action`）：',
    '1. 必须放行（`no_action`）：',
    '   - 日常口癖脏话/情绪粗口（只要不是针对群内具体真人的恶意攻击）、吐槽游戏/厂商/策划/角色强度（如“这扎啤/垃圾游戏”“滚木”等）；',
    '   - 游戏圈与互联网黑话、节奏老梗、玩家自嘲戏称（如“大白兔”等活动溢价梗、“XX批”等圈内戏称）、熟人正常玩梗互损；',
    '   - 引用讨论某个词，或符合【白名单词】的正当场景（如校内招新/正当通知）。',
    '2. 严禁脑补受害群友：判定“人身攻击/挑衅威胁”时，被攻击目标必须是 `@某人` 或【最近上下文】中真实发言的群友（核对昵称与 #QQ号）。若提到的名字不在上下文真实群友中，默认是圈内梗、角色或外部事物，一律 `no_action`。',
    '3. 必须处置的真违规：',
    '   - 非白名单场景的广告与引流：拉人进群/加群/扫码、引导私加（加我/私我/看主页/联系我）、兼职/赚外快/刷单/返利推广、涉黄涉赌涉诈，以及针对【违禁词/强违禁词】的恶意谐音拆字绕过；',
    '   - 针对群内真实具体成员的恶意辱骂、开盒威胁或持续骚扰。',
    '- 处置尺度：',
    '  - 擦边引流或针对真实群友的初犯冲突：`warn_member`，必要时配 `delete_message`；日常口嗨脏话与吐槽游戏绝不警告。',
    `  - 明确违规（引流拉群、私加赚外快/广告、恶意绕过违禁词、恶意辱骂真实群友）：调用 \`mute_member\`（1~${maxMute} 分钟）${input.allowDelete ? '，并同时调用 `delete_message` 撤回' : ''}。`,
    input.allowKickPropose
      ? '  - 极严重违规（恶意广告号、屡教不改、严重违法/涉黄/诈骗/恶劣攻击）：调用 `propose_kick` 提交管理员审批（不会直接踢人）。'
      : '  - 当前群未开启踢人提议，最高仅可禁言。',
    '- 必须通过调用工具给出最终决定；不要在文本里闲聊。',
  ].join('\n');
}

function buildModerationUserPrompt(input: AiModerationInput): string {
  const sections: string[] = [];
  const isMultiBatch = Array.isArray(input.batchItems) && input.batchItems.length > 1;
  sections.push(`群号：${input.groupId}`);
  if (!isMultiBatch) {
    sections.push(`发言人：${input.userName}（QQ: ${input.userId}，近期累计违规：${input.recentViolationCount} 次）`);
    if (input.userRiskSummary) {
      sections.push(`【历史风险回灌】${input.userRiskSummary}`);
    }
  }
  if (input.bannedWords.length) {
    sections.push(`【违禁词清单】${input.bannedWords.slice(0, 60).join('、')}`);
  }
  if (input.strongKeywords.length) {
    sections.push(`【强违禁词（无视白名单）】${input.strongKeywords.slice(0, 40).join('、')}`);
  }
  if (input.whitelistKeywords.length) {
    sections.push(`【白名单词（正当场景参考）】${input.whitelistKeywords.slice(0, 40).join('、')}`);
  }
  if (input.ruleHint) {
    sections.push(`【规则粗筛提示】${input.ruleHint}`);
  }
  if (Array.isArray(input.contextNotes) && input.contextNotes.length) {
    sections.push(`【本群黑话与防误判经验】\n${input.contextNotes.map((n) => `- ${n}`).join('\n')}`);
  }
  if (input.recentContext.length) {
    sections.push(`【最近上下文】\n${input.recentContext.slice(-8).join('\n')}`);
  }
  if (isMultiBatch) {
    const batchLines = input.batchItems!.map((it) => {
      const risk = it.userRiskSummary ? `，${it.userRiskSummary}` : '';
      return `[#${it.index}] ${it.userName}（QQ: ${it.userId}，近期违规：${Number(it.recentViolationCount || 0)} 次${risk}）: ${it.text}`;
    });
    sections.push([
      `【待审消息批次（共 ${input.batchItems!.length} 条，编号 #1~#${input.batchItems!.length}）】`,
      ...batchLines,
      '批量规则：若整批均为正常群聊，调用一次 `no_action`；若其中某条确实违规，调用对应处置工具并传入 `target_index` 指定该违规消息的编号（严禁连坐同批次正常发言的其他群友）。',
    ].join('\n'));
  } else {
    sections.push(`【待审消息】\n${input.text}`);
  }
  sections.push('请根据以上信息调用合适的管控工具。');
  return sections.join('\n\n');
}

export async function evaluateModerationWithAi(
  caller: ToolChatCaller,
  input: AiModerationInput,
): Promise<AiModerationDecision> {
  const maxMute = Math.max(1, Math.min(1440, Number(input.maxMuteMinutes || 60)));

  let action: ModerationActionKind = 'none';
  let deleteMessage = false;
  let muteMinutes = 0;
  let reason = '';
  let severity: 'low' | 'medium' | 'high' = 'low';
  let targetIndex: number | undefined;
  let decided = false;

  const recordTargetIndex = (raw: any) => {
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n >= 1) targetIndex = n;
  };

  const tools: ToolDefinition[] = [
    {
      name: 'no_action',
      description: '判定消息不构成违规（正常讨论、误报、符合白名单正当场景），放行不处理。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '简短放行理由' },
        },
        required: ['reason'],
      },
      async execute(args) {
        if (!decided) {
          action = 'none';
          reason = String(args?.reason || '正常消息');
          decided = true;
        }
        return JSON.stringify({ ok: true, recorded: 'no_action' });
      },
    },
    {
      name: 'warn_member',
      description: '判定为轻微违规，仅发送口头警告并记录一次违规，不禁言不踢人。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '简短违规理由（展示给群内与监控）' },
          target_index: { type: 'integer', description: '批量送审时违规消息编号（从 1 开始）；单条送审可省略' },
        },
        required: ['reason'],
      },
      async execute(args) {
        if (action === 'none') action = 'warn';
        reason = String(args?.reason || reason || '轻微违规');
        severity = 'low';
        recordTargetIndex(args?.target_index);
        decided = true;
        return JSON.stringify({ ok: true, recorded: 'warn_member' });
      },
    },
  ];

  if (input.allowDelete) {
    tools.push({
      name: 'delete_message',
      description: '撤回当前违规消息（可单独使用，也可与 warn_member / mute_member / propose_kick 同时调用）。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '撤回理由' },
          target_index: { type: 'integer', description: '批量送审时违规消息编号（从 1 开始）；单条送审可省略' },
        },
        required: ['reason'],
      },
      async execute(args) {
        deleteMessage = true;
        if (action === 'none') action = 'delete';
        if (!reason) reason = String(args?.reason || '违规内容');
        if (severity === 'low') severity = 'medium';
        recordTargetIndex(args?.target_index);
        decided = true;
        return JSON.stringify({ ok: true, recorded: 'delete_message' });
      },
    });
  }

  tools.push({
    name: 'mute_member',
    description: `禁言该发言人指定分钟数（范围 1~${maxMute} 分钟）。`,
    parameters: {
      type: 'object',
      properties: {
        minutes: { type: 'integer', description: `禁言分钟数（1~${maxMute}）` },
        reason: { type: 'string', description: '禁言理由' },
        target_index: { type: 'integer', description: '批量送审时违规消息编号（从 1 开始）；单条送审可省略' },
      },
      required: ['minutes', 'reason'],
    },
    async execute(args) {
      const mins = Math.max(1, Math.min(maxMute, Math.round(Number(args?.minutes || 10))));
      if (action !== 'propose_kick') action = 'mute';
      muteMinutes = Math.max(muteMinutes, mins);
      reason = String(args?.reason || reason || '违规发言');
      severity = 'medium';
      recordTargetIndex(args?.target_index);
      decided = true;
      return JSON.stringify({ ok: true, recorded: 'mute_member', minutes: mins });
    },
  });

  if (input.allowKickPropose) {
    tools.push({
      name: 'propose_kick',
      description: '发起踢人审批单（不会立即踢人，等待管理员/群主/插件主人审批）。仅用于严重违规。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '建议踢人的详细理由与证据' },
          severity: { type: 'string', enum: ['medium', 'high'], description: '严重程度' },
          target_index: { type: 'integer', description: '批量送审时违规消息编号（从 1 开始）；单条送审可省略' },
        },
        required: ['reason'],
      },
      async execute(args) {
        action = 'propose_kick';
        reason = String(args?.reason || reason || '严重违规');
        severity = args?.severity === 'medium' ? 'medium' : 'high';
        recordTargetIndex(args?.target_index);
        decided = true;
        return JSON.stringify({ ok: true, recorded: 'propose_kick' });
      },
    });
  }

  const loopResult = await runToolLoop(caller, {
    system: buildModerationSystemPrompt(input),
    user: buildModerationUserPrompt(input),
    tools,
    toolChoice: 'required',
    temperature: Number(input.temperature ?? 0.2),
    maxTokens: Number(input.maxTokens ?? 300),
    model: input.model,
    disableThinking: input.disableThinking !== false,
    maxRounds: 1,
    deadlineMs: 9000,
    finalizeOnLimit: false,
    context: {
      groupId: input.groupId,
      userId: input.userId,
      traceId: input.traceId,
    },
  });

  if (!decided && !loopResult.ok) {
    return {
      ok: false,
      handled: false,
      action: 'none',
      deleteMessage: false,
      muteMinutes: 0,
      reason: '',
      severity: 'low',
      dryRun: input.dryRun,
      error: loopResult.error || 'moderation-ai-failed',
    };
  }

  const handled = action !== 'none' || deleteMessage;
  return {
    ok: true,
    handled,
    action,
    deleteMessage,
    muteMinutes,
    reason: reason || (handled ? 'AI 判定违规' : '正常消息'),
    severity,
    dryRun: input.dryRun,
    targetIndex,
  };
}
