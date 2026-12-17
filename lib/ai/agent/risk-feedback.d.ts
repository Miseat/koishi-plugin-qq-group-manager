/**
 * Agent 结果回灌：用户衰减风险画像计算（纯 TypeScript，零 Koishi 依赖）。
 *
 * 防确认偏差铁律：
 * 1. 只将 `upheld`（已确认有效）计为全权重正样本（1.0），`executed`（宽限期内未撤销）计半权重（0.5）；
 * 2. `revoked`（已撤销）与 `rejected`（踢人审批驳回）绝不计入违规分，而是单独统计为误伤提醒；
 * 3. 时间衰减：30 天半衰期，老违规自然淡化；
 * 4. 风险倍率上限：1.5x，防止历史记录把一次轻微发言无限放大。
 */
export interface UserDecisionRecord {
    decision_id?: string;
    action: string;
    severity?: string;
    status: string;
    reason?: string;
    duration_min?: number;
    created_at: number;
}
export interface UserRiskSummary {
    upheldCount: number;
    executedCount: number;
    revokedCount: number;
    rejectedCount: number;
    decayedScore: number;
    riskMultiplier: number;
    level: 'low' | 'medium' | 'high';
    cautionFalsePositive: boolean;
    recentRevokeReasons: string[];
    promptText: string;
}
export declare function computeUserRiskSummary(records: UserDecisionRecord[], now?: number): UserRiskSummary;
