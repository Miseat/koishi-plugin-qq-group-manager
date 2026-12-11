/**
 * 有界 Tool Calling 循环控制器。
 *
 * 特点：
 * - 完全不依赖 Koishi，只依赖抽象的 `caller(ChatRequest) => Promise<ChatResult>`；
 * - 支持单轮并行多个 tool_calls；
 * - 硬边界：最大轮次（默认 3）、总超时 deadline（默认 12 秒）、单工具超时；
 * - 累加多轮 token usage，方便监控统计；
 * - 达到上限或超时后，若有工具结果，自动带已有结果做一次无工具收尾回复。
 */
import { type ToolChatCaller, type ToolLoopOptions, type ToolLoopResult } from './types';
export declare function runToolLoop(caller: ToolChatCaller, options: ToolLoopOptions): Promise<ToolLoopResult>;
