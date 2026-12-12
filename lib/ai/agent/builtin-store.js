"use strict";
/**
 * 主插件内置 Agent 决策/结果/策略持久化存储（纯 TypeScript，零外部依赖）。
 *
 * 当未安装 `qqgm-sqlite` 时自动启用，提供与 `qqgm-sqlite` 的 `AgentDecisionStore`
 * 完全一致的接口，落盘到 `data/qqgm-agent-store.json`（原子写盘 + 保留期自动裁剪）。
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.BuiltinAgentStore = void 0;
exports.extractBigrams = extractBigrams;
exports.hybridLexicalScore = hybridLexicalScore;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const crypto = __importStar(require("node:crypto"));
function extractBigrams(text) {
    const s = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!s)
        return new Set();
    const out = new Set();
    for (const m of s.match(/[a-z0-9_]{2,}/g) || [])
        out.add(m);
    for (const seg of s.match(/[\u4e00-\u9fa5]+/g) || []) {
        if (seg.length === 1)
            out.add(seg);
        else {
            for (let i = 0; i < seg.length - 1; i += 1)
                out.add(seg.slice(i, i + 2));
        }
    }
    return out;
}
function hybridLexicalScore(query, target) {
    const q = String(query || '').toLowerCase().trim();
    const t = String(target || '').toLowerCase().trim();
    if (!q || !t)
        return 0;
    const direct = t.includes(q) ? Math.min(1, 0.72 + Math.min(0.28, q.length / 20)) : 0;
    const qSet = extractBigrams(q);
    const tSet = extractBigrams(t);
    if (!qSet.size || !tSet.size)
        return direct;
    let hit = 0;
    for (const tok of qSet)
        if (tSet.has(tok))
            hit += 1;
    const recall = hit / qSet.size;
    const jaccard = hit / (qSet.size + tSet.size - hit || 1);
    return Math.max(direct, 0.75 * recall + 0.25 * jaccard);
}
function normalizeId(value) {
    return String(value == null ? '' : value).trim().replace(/[^\d]/g, '') || String(value == null ? '' : value).trim();
}
function makeDecisionId(now = Date.now()) {
    const d = new Date(now);
    const stamp = [
        String(d.getFullYear()).slice(-2),
        String(d.getMonth() + 1).padStart(2, '0'),
        String(d.getDate()).padStart(2, '0'),
    ].join('');
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `D${stamp}-${rand}`;
}
class BuiltinAgentStore {
    file;
    data = null;
    maxDecisions;
    constructor(baseDir, options = {}) {
        this.file = path.resolve(baseDir || process.cwd(), options.file || 'data/qqgm-agent-store.json');
        this.maxDecisions = Math.max(100, Number(options.maxDecisions || 2000));
    }
    load() {
        if (this.data)
            return this.data;
        try {
            const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            this.data = {
                version: 1,
                decisions: Array.isArray(parsed?.decisions) ? parsed.decisions : [],
                outcomes: Array.isArray(parsed?.outcomes) ? parsed.outcomes : [],
                policies: Array.isArray(parsed?.policies) ? parsed.policies : [],
                messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
                topics: Array.isArray(parsed?.topics) ? parsed.topics : [],
                seqCounters: parsed?.seqCounters && typeof parsed.seqCounters === 'object' ? parsed.seqCounters : {},
                reflections: Array.isArray(parsed?.reflections) ? parsed.reflections : [],
                rejectedReflections: Array.isArray(parsed?.rejectedReflections) ? parsed.rejectedReflections : [],
            };
        }
        catch {
            this.data = { version: 1, decisions: [], outcomes: [], policies: [], messages: [], topics: [], seqCounters: {}, reflections: [], rejectedReflections: [] };
        }
        return this.data;
    }
    flush() {
        const store = this.load();
        if (store.decisions.length > this.maxDecisions) {
            store.decisions.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
            const kept = store.decisions.slice(0, this.maxDecisions);
            const keepIds = new Set(kept.map((d) => d.decision_id));
            store.decisions = kept;
            store.outcomes = store.outcomes.filter((o) => keepIds.has(o.decision_id));
        }
        if (Array.isArray(store.messages) && store.messages.length > 1500) {
            store.messages = store.messages.slice(-1500);
        }
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const tmp = `${this.file}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
            fs.renameSync(tmp, this.file);
        }
        catch {
            /* 写盘失败不影响主流程 */
        }
    }
    recordDecision(entry = {}) {
        const store = this.load();
        const now = Number(entry.createdAt || entry.created_at) || Date.now();
        const decisionId = String(entry.decisionId || entry.decision_id || '').trim() || makeDecisionId(now);
        const existing = store.decisions.find((d) => d.decision_id === decisionId);
        const dryRun = Boolean(entry.dryRun || entry.dry_run);
        const status = String(entry.status || (dryRun ? 'dry_run' : 'executed')).trim();
        if (existing) {
            existing.status = status;
            if (entry.ticketId || entry.ticket_id)
                existing.ticket_id = String(entry.ticketId || entry.ticket_id);
            existing.updated_at = now;
        }
        else {
            store.decisions.unshift({
                decision_id: decisionId,
                group_id: normalizeId(entry.groupId || entry.group_id),
                user_id: String(entry.userId || entry.user_id || '').trim(),
                user_name: String(entry.userName || entry.user_name || ''),
                message_id: String(entry.messageId || entry.message_id || ''),
                source: String(entry.source || 'ai'),
                action: String(entry.action || 'none').trim(),
                severity: String(entry.severity || 'medium'),
                duration_min: Math.max(0, Math.round(Number(entry.durationMin ?? entry.duration_min ?? 0) || 0)),
                deleted: Boolean(entry.deleted),
                dry_run: dryRun,
                reason: String(entry.reason || ''),
                snippet: String(entry.snippet || '').slice(0, 240),
                evidence: entry.evidence ?? null,
                params: entry.params ?? null,
                policy_version: Number(entry.policyVersion ?? entry.policy_version ?? 0) || 0,
                ticket_id: String(entry.ticketId || entry.ticket_id || ''),
                status,
                created_at: now,
                updated_at: now,
            });
        }
        this.flush();
        return this.getDecision(decisionId);
    }
    listOutcomes(decisionId) {
        const id = String(decisionId || '').trim();
        if (!id)
            return [];
        const store = this.load();
        return store.outcomes
            .filter((o) => o.decision_id === id)
            .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0) || Number(b.id || 0) - Number(a.id || 0))
            .map((o) => ({ ...o }));
    }
    getDecision(decisionId) {
        const id = String(decisionId || '').trim().replace(/^#/, '');
        if (!id)
            return null;
        const store = this.load();
        const row = store.decisions.find((d) => d.decision_id === id)
            || store.decisions.find((d) => String(d.decision_id || '').toUpperCase() === id.toUpperCase())
            || store.decisions.find((d) => d.ticket_id && d.ticket_id === id);
        if (!row)
            return null;
        return { ...row, outcomes: this.listOutcomes(row.decision_id) };
    }
    addOutcome(decisionId, opts = {}) {
        const existing = this.getDecision(decisionId);
        if (!existing)
            return null;
        const store = this.load();
        const now = Date.now();
        const outcomeType = String(opts.type || 'upheld').trim();
        const nextId = store.outcomes.reduce((m, o) => Math.max(m, Number(o.id || 0)), 0) + 1;
        store.outcomes.push({
            id: nextId,
            decision_id: existing.decision_id,
            type: outcomeType,
            operator_id: String(opts.operatorId || ''),
            operator_name: String(opts.operatorName || ''),
            reason: String(opts.reason || ''),
            meta: opts.meta ?? null,
            created_at: now,
        });
        const row = store.decisions.find((d) => d.decision_id === existing.decision_id);
        if (row) {
            const nextStatus = opts.updateStatus !== undefined
                ? opts.updateStatus
                : (['upheld', 'revoked', 'rejected', 'expired'].includes(outcomeType) ? outcomeType : row.status);
            if (nextStatus)
                row.status = String(nextStatus);
            row.updated_at = now;
        }
        this.flush();
        return this.getDecision(existing.decision_id);
    }
    listDecisions(opts = {}) {
        const store = this.load();
        let list = store.decisions.slice();
        if (opts.groupId) {
            const gid = normalizeId(opts.groupId);
            list = list.filter((d) => d.group_id === gid);
        }
        if (opts.userId) {
            const uid = String(opts.userId).trim();
            list = list.filter((d) => d.user_id === uid);
        }
        if (opts.status) {
            const st = String(opts.status).trim();
            list = list.filter((d) => d.status === st);
        }
        if (opts.source) {
            const src = String(opts.source).trim();
            list = list.filter((d) => d.source === src);
        }
        list.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
        const lim = Math.max(1, Math.min(200, Number(opts.limit) || 50));
        const off = Math.max(0, Number(opts.offset) || 0);
        return list.slice(off, off + lim).map((d) => ({ ...d, outcomes: this.listOutcomes(d.decision_id) }));
    }
    autoUpholdPending(graceMs = 24 * 3600_000, now = Date.now()) {
        const cutoff = Number(now) - Math.max(60_000, Number(graceMs) || 24 * 3600_000);
        const store = this.load();
        const targets = store.decisions.filter((d) => d.status === 'executed' && !d.dry_run && Number(d.created_at || 0) <= cutoff);
        let updated = 0;
        for (const d of targets.slice(0, 200)) {
            this.addOutcome(d.decision_id, {
                type: 'upheld',
                operatorId: 'system',
                operatorName: 'auto-uphold',
                reason: '超过宽限期无异议，自动确认有效',
                updateStatus: 'upheld',
            });
            updated += 1;
        }
        return updated;
    }
    getUserRiskHistory(groupId, userId, opts = {}) {
        const gid = normalizeId(groupId);
        const uid = String(userId || '').trim();
        if (!gid || !uid)
            return [];
        const now = Number(opts.now || Date.now());
        const since = now - Math.max(1, Number(opts.windowDays) || 30) * 86400_000;
        const store = this.load();
        return store.decisions
            .filter((d) => d.group_id === gid && d.user_id === uid && !d.dry_run && Number(d.created_at || 0) >= since)
            .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
            .slice(0, 100);
    }
    savePolicyVersion(opts = {}) {
        const store = this.load();
        const kind = String(opts.scopeKind || 'group');
        const id = kind === 'global' ? '' : normalizeId(opts.scopeId);
        let maxVer = 0;
        for (const p of store.policies) {
            if (p.scope_kind === kind && p.scope_id === id) {
                p.active = false;
                maxVer = Math.max(maxVer, Number(p.version || 0));
            }
        }
        const row = {
            id: store.policies.length + 1,
            scope_kind: kind,
            scope_id: id,
            version: maxVer + 1,
            params: opts.params || {},
            reason: String(opts.reason || ''),
            created_by: String(opts.createdBy || 'webui'),
            active: true,
            created_at: Date.now(),
        };
        store.policies.unshift(row);
        this.flush();
        return { ...row };
    }
    getActivePolicyVersion(scopeKind = 'group', scopeId = '') {
        const kind = String(scopeKind || 'group');
        const id = kind === 'global' ? '' : normalizeId(scopeId);
        const row = this.load().policies.find((p) => p.scope_kind === kind && p.scope_id === id && p.active);
        return row ? { ...row } : null;
    }
    listPolicyVersions(opts = {}) {
        const kind = String(opts.scopeKind || 'group');
        const id = kind === 'global' ? '' : normalizeId(opts.scopeId);
        const lim = Math.max(1, Math.min(100, Number(opts.limit) || 20));
        return this.load().policies
            .filter((p) => p.scope_kind === kind && p.scope_id === id)
            .sort((a, b) => Number(b.version || 0) - Number(a.version || 0))
            .slice(0, lim)
            .map((p) => ({ ...p }));
    }
    rollbackPolicyVersion(opts = {}) {
        const kind = String(opts.scopeKind || 'group');
        const id = kind === 'global' ? '' : normalizeId(opts.scopeId);
        const ver = Number(opts.targetVersion || 0);
        if (!ver)
            return null;
        const target = this.load().policies.find((p) => p.scope_kind === kind && p.scope_id === id && Number(p.version) === ver);
        if (!target)
            return null;
        const note = opts.reason ? `回滚至 v${ver}：${opts.reason}` : `回滚至 v${ver}`;
        return this.savePolicyVersion({
            scopeKind: kind,
            scopeId: id,
            params: target.params || {},
            reason: note,
            createdBy: opts.createdBy || 'webui',
        });
    }
    stats(opts = {}) {
        const store = this.load();
        const gid = opts.groupId ? normalizeId(opts.groupId) : '';
        const days = Number(opts.days ?? 30);
        const since = days > 0 ? Date.now() - days * 86400_000 : 0;
        const counts = {
            total: 0,
            executed: 0,
            upheld: 0,
            revoked: 0,
            rejected: 0,
            pending_approval: 0,
            dry_run: 0,
            expired: 0,
            failed: 0,
        };
        for (const d of store.decisions) {
            if (gid && d.group_id !== gid)
                continue;
            if (since && Number(d.created_at || 0) < since)
                continue;
            counts.total += 1;
            if (d.status in counts)
                counts[d.status] += 1;
        }
        const effectiveTotal = counts.executed + counts.upheld + counts.revoked;
        const revokeRate = effectiveTotal > 0 ? Number((counts.revoked / effectiveTotal).toFixed(4)) : 0;
        return {
            ...counts,
            effectiveTotal,
            revokeRate,
            policyVersions: store.policies.length,
            messages: (store.messages || []).length,
            activeTopics: (store.topics || []).filter((t) => t.status === 'active' || t.status === 'drifting').length,
        };
    }
    recordMessage(opts = {}) {
        const gid = normalizeId(opts.groupId);
        const text = String(opts.content || '').trim();
        if (!gid || !text)
            return null;
        const store = this.load();
        store.messages = store.messages || [];
        store.seqCounters = store.seqCounters || {};
        const mid = String(opts.messageId || '').trim();
        if (mid) {
            const dup = store.messages.find((m) => m.group_id === gid && m.message_id === mid);
            if (dup)
                return { ...dup };
        }
        const seq = Number(store.seqCounters[gid] || 0) + 1;
        store.seqCounters[gid] = seq;
        const row = {
            id: seq,
            group_id: gid,
            seq,
            message_id: mid,
            user_id: String(opts.userId || '').trim(),
            user_name: String(opts.userName || '').slice(0, 64),
            content: text.slice(0, 1200),
            topic_id: String(opts.topicId || '').slice(0, 64),
            in_context: opts.inContext === false || opts.inContext === 0 ? 0 : 1,
            created_at: Number(opts.createdAt) || Date.now(),
        };
        store.messages.push(row);
        this.flush();
        return { ...row };
    }
    searchMessages(opts = {}) {
        const gid = normalizeId(opts.groupId);
        if (!gid)
            return [];
        const uid = String(opts.userId || '').trim();
        const kw = String(opts.keyword || '').trim();
        const lim = Math.max(1, Math.min(50, Number(opts.limit) || 12));
        const sinceMs = Number(opts.sinceMs || 0);
        const now = Number(opts.now || Date.now());
        const store = this.load();
        const rows = (store.messages || [])
            .filter((m) => m.group_id === gid && (!uid || m.user_id === uid) && (!sinceMs || Number(m.created_at || 0) >= sinceMs))
            .slice(-400);
        if (!kw)
            return rows.slice(-lim).map((r) => ({ ...r, score: 1 }));
        const scored = [];
        for (const r of rows) {
            const lex = hybridLexicalScore(kw, `${r.user_name || ''} ${r.content || ''}`);
            if (lex < 0.12)
                continue;
            const ageDays = Math.max(0, (now - Number(r.created_at || now)) / 86400_000);
            const decay = Math.pow(0.5, ageDays / 14);
            scored.push({ ...r, score: Number((0.8 * lex + 0.2 * decay).toFixed(4)) });
        }
        scored.sort((a, b) => b.score - a.score || b.seq - a.seq);
        return scored.slice(0, lim);
    }
    pruneMessages(retentionDays = 30, now = Date.now()) {
        const cutoff = Number(now) - Math.max(1, Number(retentionDays) || 30) * 86400_000;
        const store = this.load();
        const before = (store.messages || []).length;
        store.messages = (store.messages || []).filter((m) => Number(m.created_at || 0) >= cutoff);
        const removed = before - store.messages.length;
        if (removed > 0)
            this.flush();
        return removed;
    }
    updateTopicState(groupId, opts = {}) {
        const gid = normalizeId(groupId);
        if (!gid)
            return null;
        const ts = Number(opts.now) || Date.now();
        const store = this.load();
        store.topics = store.topics || [];
        const cleanName = String(opts.name || '').trim().slice(0, 48);
        const key = String(opts.topicKey || cleanName).trim().toLowerCase().slice(0, 64);
        const kwList = Array.isArray(opts.keywords)
            ? Array.from(new Set(opts.keywords.map((k) => String(k || '').trim()).filter((k) => k.length >= 2))).slice(0, 12)
            : [];
        let current = null;
        if (key && cleanName && (kwList.length > 0 || cleanName.length >= 2)) {
            const existing = store.topics.find((t) => t.group_id === gid && t.topic_key === key);
            if (existing) {
                existing.hit_count = Number(existing.hit_count || 0) + 1;
                existing.drift_count = 0;
                existing.last_active_at = ts;
                existing.name = cleanName;
                existing.keywords = Array.from(new Set([...(existing.keywords || []), ...kwList])).slice(0, 12);
                if (existing.status === 'candidate' && existing.hit_count >= 2)
                    existing.status = 'active';
                else if (existing.status === 'drifting' || existing.status === 'retired')
                    existing.status = 'active';
                current = existing;
            }
            else {
                current = {
                    id: store.topics.length + 1,
                    group_id: gid,
                    topic_key: key,
                    name: cleanName,
                    keywords: kwList,
                    status: 'candidate',
                    hit_count: 1,
                    drift_count: 0,
                    last_active_at: ts,
                    created_at: ts,
                };
                store.topics.push(current);
            }
        }
        for (const row of store.topics) {
            if (row.group_id !== gid || (current && row === current))
                continue;
            if (row.status !== 'active' && row.status !== 'drifting')
                continue;
            row.drift_count = Number(row.drift_count || 0) + 1;
            const idleMs = ts - Number(row.last_active_at || ts);
            if (row.status === 'active' && ((row.drift_count >= 6 && idleMs >= 15 * 60_000) || row.drift_count >= 12)) {
                row.status = 'drifting';
            }
            else if (row.status === 'drifting' && (idleMs >= 2 * 3600_000 || row.drift_count >= 18)) {
                row.status = 'retired';
            }
        }
        const actives = store.topics
            .filter((t) => t.group_id === gid && t.status === 'active')
            .sort((a, b) => Number(b.last_active_at || 0) - Number(a.last_active_at || 0));
        if (actives.length > 3) {
            for (const extra of actives.slice(3))
                extra.status = 'drifting';
        }
        this.flush();
        return current ? { ...current } : null;
    }
    listTopics(groupId, opts = {}) {
        const gid = normalizeId(groupId);
        if (!gid)
            return [];
        const lim = Math.max(1, Math.min(50, Number(opts.limit) || 10));
        const order = { active: 0, drifting: 1, candidate: 2, retired: 3 };
        return (this.load().topics || [])
            .filter((t) => t.group_id === gid && (!opts.status || t.status === opts.status))
            .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || Number(b.last_active_at || 0) - Number(a.last_active_at || 0))
            .slice(0, lim)
            .map((t) => ({ ...t }));
    }
    /** 无 sqlite 兜底：记录反思记忆（带 source=reflection 与防重写指纹检查） */
    addReflection(entry) {
        const content = String(entry?.content || '').trim();
        if (!content)
            return null;
        const gid = normalizeId(entry.groupId);
        const store = this.load();
        if (!Array.isArray(store.reflections))
            store.reflections = [];
        if (!Array.isArray(store.rejectedReflections))
            store.rejectedReflections = [];
        const hash = crypto.createHash('sha1').update(content).digest('hex');
        const rejected = store.rejectedReflections.some((r) => (r.scope_id === gid && (r.hash === hash || hybridLexicalScore(content, r.note || '') >= 0.72)));
        if (rejected)
            return null;
        const now = Date.now();
        const id = store.reflections.reduce((m, r) => Math.max(m, Number(r.id || 0)), 0) + 1;
        const item = {
            id,
            scope_kind: 'group',
            scope_id: gid,
            category: String(entry.category || '对话纠错'),
            label: String(entry.label || '对话反思 · 对话纠错'),
            content,
            hash,
            source: 'reflection',
            status: 'active',
            active: true,
            confidence: 0.65,
            created_at: now,
            updated_at: now,
        };
        store.reflections.unshift(item);
        if (store.reflections.length > 300)
            store.reflections = store.reflections.slice(0, 300);
        this.flush();
        return { ...item };
    }
    listReflections(opts = {}) {
        const store = this.load();
        const gid = opts.groupId ? normalizeId(opts.groupId) : '';
        const lim = Math.max(1, Math.min(200, Number(opts.limit) || 50));
        return (store.reflections || [])
            .filter((r) => (!gid || r.scope_id === gid) && (opts.includeInactive !== false || r.active))
            .slice(0, lim)
            .map((r) => ({ ...r }));
    }
    rejectReflection(id, opts = {}) {
        const numId = Number(id || 0);
        if (!numId)
            return { ok: false, error: '无效记忆 ID' };
        const store = this.load();
        if (!Array.isArray(store.reflections))
            store.reflections = [];
        if (!Array.isArray(store.rejectedReflections))
            store.rejectedReflections = [];
        const row = store.reflections.find((r) => Number(r.id) === numId);
        if (!row)
            return { ok: false, error: '未找到该条反思记忆' };
        const now = Date.now();
        row.active = false;
        row.status = 'rejected';
        row.updated_at = now;
        store.rejectedReflections.unshift({
            scope_kind: row.scope_kind || 'group',
            scope_id: row.scope_id || '',
            hash: row.hash || crypto.createHash('sha1').update(String(row.content || '')).digest('hex'),
            note: String(row.content || '').slice(0, 200),
            rejected_by: String(opts.operator || 'admin'),
            created_at: now,
        });
        if (store.rejectedReflections.length > 500) {
            store.rejectedReflections = store.rejectedReflections.slice(0, 500);
        }
        this.flush();
        return { ok: true, id: numId };
    }
    restoreReflection(id, opts = {}) {
        const numId = Number(id || 0);
        if (!numId)
            return { ok: false, error: '无效记忆 ID' };
        const store = this.load();
        if (!Array.isArray(store.reflections))
            store.reflections = [];
        if (!Array.isArray(store.rejectedReflections))
            store.rejectedReflections = [];
        const row = store.reflections.find((r) => Number(r.id) === numId);
        if (!row)
            return { ok: false, error: '未找到该条反思记忆' };
        const now = Date.now();
        row.active = true;
        row.status = 'active';
        row.updated_at = now;
        const h = row.hash || crypto.createHash('sha1').update(String(row.content || '')).digest('hex');
        store.rejectedReflections = store.rejectedReflections.filter((r) => !(r.scope_id === (row.scope_id || '') && r.hash === h));
        this.flush();
        return { ok: true, id: numId };
    }
}
exports.BuiltinAgentStore = BuiltinAgentStore;
