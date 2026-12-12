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
export declare class ReflectionRateLimiter {
    private readonly maxPerHour;
    private readonly buckets;
    constructor(maxPerHour?: number);
    allow(groupId: string, now?: number): boolean;
}
export declare function reflectOnRevokedDecision(caller: ToolChatCaller, input: ReflectionInput): Promise<ReflectionResult>;
