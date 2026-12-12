/**
 * 结构化意图路由器（纯 TypeScript，零额外模型调用）。
 *
 * 将每条进入 Agent 的群消息分类为清晰意图并给出理由，
 * 用于：
 * 1. 结构化 Trace 日志（[agent-intent]）；
 * 2. 辅助决策工具暴露与观测统计；
 * 3. 离线评测基准回放。
 */
export type IntentKind = 'admin_command' | 'moderation_risk' | 'memory_query' | 'direct_qa' | 'followup' | 'ambient_chat';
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
export declare function classifyIntent(input: IntentInput): IntentResult;
