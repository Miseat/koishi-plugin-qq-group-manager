/**
 * 按群每日 Token/成本硬上限与自动降级守护（纯 TypeScript）。
 *
 * 当某群当日消耗超过配置的 `dailyTokenLimit`（0 表示不限）时，
 * 自动把该群的 Agent 降级为无工具单轮/纯本地规则模式，防止刷屏或死循环拉爆账单。
 */
export interface BudgetCheckResult {
    allowed: boolean;
    degraded: boolean;
    usedTokens: number;
    limitTokens: number;
    ratio: number;
    day: string;
    reason?: string;
}
export declare class GroupBudgetGuard {
    private usage;
    private keyOf;
    private bucket;
    recordUsage(groupId: string, rawUsage: any, now?: number): number;
    check(groupId: string, dailyTokenLimit: number, now?: number): BudgetCheckResult;
    shouldLogDegraded(groupId: string, now?: number): boolean;
    snapshot(groupId: string, now?: number): {
        day: string;
        tokens: number;
        calls: number;
    };
}
