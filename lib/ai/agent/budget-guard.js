"use strict";
/**
 * 按群每日 Token/成本硬上限与自动降级守护（纯 TypeScript）。
 *
 * 当某群当日消耗超过配置的 `dailyTokenLimit`（0 表示不限）时，
 * 自动把该群的 Agent 降级为无工具单轮/纯本地规则模式，防止刷屏或死循环拉爆账单。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.GroupBudgetGuard = void 0;
function dayStampOf(now) {
    const d = new Date(now + 8 * 3600_000);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}
class GroupBudgetGuard {
    usage = new Map();
    keyOf(groupId) {
        return String(groupId || 'global').trim() || 'global';
    }
    bucket(groupId, now = Date.now()) {
        const key = this.keyOf(groupId);
        const day = dayStampOf(now);
        const cur = this.usage.get(key);
        if (!cur || cur.day !== day) {
            const fresh = { day, tokens: 0, calls: 0, degradedLogged: false };
            this.usage.set(key, fresh);
            return fresh;
        }
        return cur;
    }
    recordUsage(groupId, rawUsage, now = Date.now()) {
        if (!rawUsage || typeof rawUsage !== 'object')
            return this.bucket(groupId, now).tokens;
        const total = Number(rawUsage.total_tokens
            ?? rawUsage.totalTokenCount
            ?? ((Number(rawUsage.prompt_tokens ?? rawUsage.promptTokenCount ?? 0) || 0)
                + (Number(rawUsage.completion_tokens ?? rawUsage.candidatesTokenCount ?? 0) || 0))) || 0;
        const b = this.bucket(groupId, now);
        b.tokens += Math.max(0, total);
        b.calls += 1;
        return b.tokens;
    }
    check(groupId, dailyTokenLimit, now = Date.now()) {
        const limit = Math.max(0, Math.floor(Number(dailyTokenLimit) || 0));
        const b = this.bucket(groupId, now);
        if (limit <= 0) {
            return {
                allowed: true,
                degraded: false,
                usedTokens: b.tokens,
                limitTokens: 0,
                ratio: 0,
                day: b.day,
            };
        }
        const ratio = Number((b.tokens / limit).toFixed(4));
        const exceeded = b.tokens >= limit;
        return {
            allowed: !exceeded,
            degraded: exceeded,
            usedTokens: b.tokens,
            limitTokens: limit,
            ratio,
            day: b.day,
            reason: exceeded ? `当日群 token 消耗 ${b.tokens}/${limit} 已达上限，自动降级` : undefined,
        };
    }
    shouldLogDegraded(groupId, now = Date.now()) {
        const b = this.bucket(groupId, now);
        if (b.degradedLogged)
            return false;
        b.degradedLogged = true;
        return true;
    }
    snapshot(groupId, now = Date.now()) {
        const b = this.bucket(groupId, now);
        return { day: b.day, tokens: b.tokens, calls: b.calls };
    }
}
exports.GroupBudgetGuard = GroupBudgetGuard;
