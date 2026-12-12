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

export type AiModerationMode = 'hybrid' | 'all';

export type ModerationActionKind = 'none' | 'warn' | 'delete' | 'mute' | 'propose_kick';

export interface AiModerationInput {
  groupId: string;
  userId: string;
  userName: string;
  messageId: string;
  text: string;
  bannedWords: string[];
  strongKeywords: string[];
  whitelistKeywords: string[];
  recentContext: string[];
  recentViolationCount: number;
  /** 由结果回灌生成的衰减风险摘要（只认 upheld，防确认偏差） */
  userRiskSummary?: string;
  /** 规则粗筛产生的低分疑似提示（如未达阈值但有部分命中，或因白名单放行） */
  ruleHint?: string;
  maxMuteMinutes: number;
  allowDelete: boolean;
  allowKickPropose: boolean;
  dryRun: boolean;
  temperature?: number;
  maxTokens?: number;
  model?: string;
  traceId?: string;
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

function buildModerationSystemPrompt(input: AiModerationInput): string {
  const maxMute = Math.max(1, Math.min(1440, Number(input.maxMuteMinutes || 60)));
  return [
    '你是 QQ 群的自动化消息风控审核员。第一层规则粗筛已过滤最明显的字面违禁词；你的职责是对剩余消息做【语境与语义审查】，并调用受控工具作出处置。',
    '',
    '判断原则：',
    '- 结合【最近上下文】、【违禁词/强违禁词清单】与【白名单词】理解真实意图，不要只看字面词：',
    '  1. 正常聊天、善意玩笑、引用讨论某个词、符合白名单正当场景（如校内招新/正当通知）的消息，一律调用 `no_action` 放行，不要误伤正常群友。',
    '  2. 任何非白名单正当场景下的引流与违规行为——包括拉人进群/加群/扫码进群、引导私加（如“加我/私我/看主页/联系我”等）、兼职/赚外快/刷单/返利/推广广告、违禁词谐音/拆字/同义变体、夹带白名单词绕过、人身攻击与骚扰——即使语气平和、不带“过时不候/后果自负”等强迫话术，也属于明确违规。',
    '  3. 强关键词（即使消息里夹带了白名单词）若语境确实属于骚扰/违规引流，应予以处置。',
    '- 处置尺度：',
    '  - 轻微擦边/初犯：优先 `warn_member`，必要时配合 `delete_message`。',
    `  - 明确违规（引流拉群、私加赚外快/广告、谐音绕过违禁词、明显辱骂骚扰）：调用 \`mute_member\`（时长 1~${maxMute} 分钟）${input.allowDelete ? '，并同时调用 `delete_message` 撤回' : ''}。`,
    input.allowKickPropose
      ? '  - 极严重违规（恶意广告号、屡教不改、严重违法/涉黄/诈骗/恶意攻击）：调用 `propose_kick` 提交给管理员审批（不会直接踢人）。'
      : '  - 当前群未开启踢人提议，最高仅可禁言。',
    '- 必须通过调用工具给出最终决定；不要在文本里闲聊。',
  ].join('\n');
}

function buildModerationUserPrompt(input: AiModerationInput): string {
  const sections: string[] = [];
  sections.push(`群号：${input.groupId}`);
  sections.push(`发言人：${input.userName}（QQ: ${input.userId}，近期累计违规：${input.recentViolationCount} 次）`);
  if (input.userRiskSummary) {
    sections.push(`【历史风险回灌】${input.userRiskSummary}`);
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
  if (input.recentContext.length) {
    sections.push(`【最近上下文】\n${input.recentContext.slice(-8).join('\n')}`);
  }
  sections.push(`【待审消息】\n${input.text}`);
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
  let decided = false;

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
        },
        required: ['reason'],
      },
      async execute(args) {
        if (action === 'none') action = 'warn';
        reason = String(args?.reason || reason || '轻微违规');
        severity = 'low';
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
        },
        required: ['reason'],
      },
      async execute(args) {
        deleteMessage = true;
        if (action === 'none') action = 'delete';
        if (!reason) reason = String(args?.reason || '违规内容');
        if (severity === 'low') severity = 'medium';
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
      },
      required: ['minutes', 'reason'],
    },
    async execute(args) {
      const mins = Math.max(1, Math.min(maxMute, Math.round(Number(args?.minutes || 10))));
      if (action !== 'propose_kick') action = 'mute';
      muteMinutes = Math.max(muteMinutes, mins);
      reason = String(args?.reason || reason || '违规发言');
      severity = 'medium';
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
        },
        required: ['reason'],
      },
      async execute(args) {
        action = 'propose_kick';
        reason = String(args?.reason || reason || '严重违规');
        severity = args?.severity === 'medium' ? 'medium' : 'high';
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
  };
}
