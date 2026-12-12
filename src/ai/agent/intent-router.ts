/**
 * 结构化意图路由器（纯 TypeScript，零额外模型调用）。
 *
 * 将每条进入 Agent 的群消息分类为清晰意图并给出理由，
 * 用于：
 * 1. 结构化 Trace 日志（[agent-intent]）；
 * 2. 辅助决策工具暴露与观测统计；
 * 3. 离线评测基准回放。
 */

export type IntentKind =
  | 'admin_command'
  | 'moderation_risk'
  | 'memory_query'
  | 'direct_qa'
  | 'followup'
  | 'ambient_chat';

export interface IntentInput {
  text: string;
  mention?: boolean;
  followup?: boolean;
  isAdmin?: boolean;
  hasQuote?: boolean;
  moderationFlagged?: boolean;
}

export interface IntentResult {
  intent: IntentKind;
  confidence: number;
  reason: string;
  suggestMemoryTool: boolean;
  suggestAdminTools: boolean;
}

const ADMIN_ACTION_RE = /(禁言|解禁|解除禁言|撤回|删掉|删了|清了|清理一下|踢了|踢出去|踢掉|移出群|黑名单|拉黑)/;
const MEMORY_QUERY_RE = /(之前|以前|上次|昨天|前天|刚才|记得|还记得|群规|约定|说过|聊过|谁说的|什么时候说|历史记录|查一下之前|忘了)/;
const QUESTION_RE = /([?？]|怎么|为什么|为啥|如何|请问|求助|帮忙|是什么|哪个|哪里|多少|能不能|可以吗|有没有|介绍一下|解释一下)/;
const RISK_HINT_RE = /(加我v|加微|兼职刷单|日结|代练|外挂|私聊领|免费领|操你妈|草泥马|nmsl|cnm|傻逼|煞笔)/i;

export function classifyIntent(input: IntentInput): IntentResult {
  const text = String(input.text || '').trim();
  const mention = Boolean(input.mention);
  const followup = Boolean(input.followup);
  const isAdmin = Boolean(input.isAdmin);
  const hasQuote = Boolean(input.hasQuote);
  const moderationFlagged = Boolean(input.moderationFlagged);

  if (moderationFlagged) {
    return {
      intent: 'moderation_risk',
      confidence: 0.95,
      reason: '上游风控/审核已标记风险',
      suggestMemoryTool: false,
      suggestAdminTools: false,
    };
  }

  if (isAdmin && (mention || followup || hasQuote) && ADMIN_ACTION_RE.test(text)) {
    return {
      intent: 'admin_command',
      confidence: 0.92,
      reason: '管理员发出明确群管操作指令',
      suggestMemoryTool: false,
      suggestAdminTools: true,
    };
  }

  if (RISK_HINT_RE.test(text)) {
    return {
      intent: 'moderation_risk',
      confidence: 0.85,
      reason: '命中高风险引流/辱骂特征',
      suggestMemoryTool: false,
      suggestAdminTools: false,
    };
  }

  if ((mention || followup) && MEMORY_QUERY_RE.test(text)) {
    return {
      intent: 'memory_query',
      confidence: 0.86,
      reason: '点名或追问涉及历史上下文/群规/过去约定',
      suggestMemoryTool: true,
      suggestAdminTools: isAdmin,
    };
  }

  if (mention && (QUESTION_RE.test(text) || text.length >= 6)) {
    return {
      intent: 'direct_qa',
      confidence: 0.82,
      reason: '明确点名提问或对话请求',
      suggestMemoryTool: MEMORY_QUERY_RE.test(text),
      suggestAdminTools: isAdmin,
    };
  }

  if (followup) {
    return {
      intent: 'followup',
      confidence: 0.78,
      reason: '点名窗口内的连续追问',
      suggestMemoryTool: MEMORY_QUERY_RE.test(text),
      suggestAdminTools: isAdmin,
    };
  }

  return {
    intent: 'ambient_chat',
    confidence: 0.75,
    reason: '群内自然闲聊/旁听消息',
    suggestMemoryTool: false,
    suggestAdminTools: false,
  };
}
