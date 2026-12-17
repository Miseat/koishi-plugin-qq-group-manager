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

const HALF_LIFE_MS = 30 * 86400_000;

function actionBaseWeight(action: string, severity?: string): number {
  const act = String(action || '').toLowerCase();
  const sev = String(severity || 'medium').toLowerCase();
  let base = 1.0;
  if (act === 'warn') base = 0.6;
  else if (act === 'delete') base = 0.9;
  else if (act === 'mute') base = 1.4;
  else if (act === 'propose_kick' || act === 'kick' || act === 'blacklist_add') base = 2.0;
  if (sev === 'high') base *= 1.25;
  else if (sev === 'low') base *= 0.75;
  return base;
}

export function computeUserRiskSummary(
  records: UserDecisionRecord[],
  now: number = Date.now(),
): UserRiskSummary {
  let upheldCount = 0;
  let executedCount = 0;
  let revokedCount = 0;
  let rejectedCount = 0;
  let decayedScore = 0;
  const recentRevokeReasons: string[] = [];

  for (const rec of records || []) {
    const status = String(rec.status || '').toLowerCase();
    const ageMs = Math.max(0, Number(now) - Number(rec.created_at || now));
    const decay = Math.pow(0.5, ageMs / HALF_LIFE_MS);

    if (status === 'upheld') {
      upheldCount += 1;
      decayedScore += actionBaseWeight(rec.action, rec.severity) * 1.0 * decay;
    } else if (status === 'executed') {
      executedCount += 1;
      decayedScore += actionBaseWeight(rec.action, rec.severity) * 0.5 * decay;
    } else if (status === 'revoked') {
      revokedCount += 1;
      if (rec.reason && recentRevokeReasons.length < 2) {
        recentRevokeReasons.push(String(rec.reason).slice(0, 40));
      }
    } else if (status === 'rejected') {
      rejectedCount += 1;
      if (rec.reason && recentRevokeReasons.length < 2) {
        recentRevokeReasons.push(String(rec.reason).slice(0, 40));
      }
    }
  }

  decayedScore = Number(decayedScore.toFixed(2));
  // 风险倍率硬上限 1.5x
  const riskMultiplier = Number(Math.min(1.5, 1 + decayedScore * 0.12).toFixed(2));
  const level: 'low' | 'medium' | 'high' =
    decayedScore >= 3.0 ? 'high' : decayedScore >= 1.2 ? 'medium' : 'low';
  const cautionFalsePositive = (revokedCount + rejectedCount) > 0;

  const parts: string[] = [];
  if (upheldCount > 0 || executedCount > 0) {
    parts.push(`近30天已确认违规 ${upheldCount} 次（待确认 ${executedCount} 次），衰减风险分 ${decayedScore}（${level}，倍率上限 ${riskMultiplier}x）`);
  } else {
    parts.push('近30天无已确认违规记录');
  }
  if (cautionFalsePositive) {
    parts.push(`注意：该用户近30天有 ${revokedCount + rejectedCount} 次处置被管理员撤销/驳回，请谨慎结合上下文避免误伤`);
  }

  return {
    upheldCount,
    executedCount,
    revokedCount,
    rejectedCount,
    decayedScore,
    riskMultiplier,
    level,
    cautionFalsePositive,
    recentRevokeReasons,
    promptText: parts.join('；'),
  };
}
