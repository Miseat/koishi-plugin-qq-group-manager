/**
 * 通用 Agent Tool 抽象与有界循环类型定义。
 *
 * 设计约束：零 Koishi 依赖，纯 TypeScript，未来脱离 Koishi 做独立 Agent 时可直接复用。
 */

import type { ChatMessage, ChatRequest, ChatResult, ToolCall, ToolSchema } from '../provider';

export interface ToolExecutionContext {
  groupId?: string;
  userId?: string;
  traceId?: string;
  signal?: AbortSignal;
  logger?: any;
}

export interface ToolDefinition<TArgs = Record<string, any>> {
  name: string;
  description: string;
  parameters: Record<string, any>;
  /** 单个工具执行的默认超时时间（毫秒） */
  timeoutMs?: number;
  execute(args: TArgs, ctx: ToolExecutionContext): Promise<string>;
}

export interface ToolTraceEntry {
  round: number;
  id: string;
  name: string;
  args: Record<string, any>;
  ok: boolean;
  durationMs: number;
  resultChars: number;
  /** 工具返回的前缀摘要（≤260字，供跨轮工作记忆提炼链接与结论） */
  resultSnippet?: string;
  error?: string;
}

export interface ToolLoopOptions {
  system: string;
  user: string;
  images?: string[];
  tools: ToolDefinition[];
  toolChoice?: 'auto' | 'none' | 'required';
  temperature?: number;
  maxTokens?: number;
  model?: string;
  /** 后台轻量任务关闭默认思考链 */
  disableThinking?: boolean;
  /** 最大工具调用轮次（默认 3，硬上限 6） */
  maxRounds?: number;
  /** 整个工具循环的总超时时间（默认 12000ms） */
  deadlineMs?: number;
  /** 允许在达到轮次/超时后，附带已有工具结果再调一次模型做最终收尾 */
  finalizeOnLimit?: boolean;
  context?: ToolExecutionContext;
  onToolExecuted?: (entry: ToolTraceEntry) => void;
}

export interface ToolLoopResult {
  ok: boolean;
  text?: string;
  error?: string;
  status?: number;
  finishReason?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cache_tokens?: number;
    reasoning_tokens?: number;
  };
  rounds: number;
  traces: ToolTraceEntry[];
  degradedFromTools?: boolean;
  degradedToText?: boolean;
  timedOut?: boolean;
}

export type ToolChatCaller = (request: ChatRequest) => Promise<ChatResult>;

export function toToolSchemas(tools: ToolDefinition[]): ToolSchema[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export type { ChatMessage, ChatRequest, ChatResult, ToolCall, ToolSchema };
