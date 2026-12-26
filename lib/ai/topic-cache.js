"use strict";
/**
 * 短期新话题缓存池（Ephemeral Topic Slots）与目标锁定 / 打断判定。
 *
 * 设计约束：
 * - 纯 TypeScript，零 Koishi 依赖，0 额外 LLM 成本；
 * - 两层话题池严格单向隔离：命中长期记忆旧池的消息不进入本缓存池；
 *   长期记忆系统只能通过 `exportReadyClusters` 只读消费活跃簇，绝不反写或修改槽位。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.EphemeralTopicCache = void 0;
exports.isTopicNoise = isTopicNoise;
exports.textSimilarity = textSimilarity;
exports.selectBurstTarget = selectBurstTarget;
exports.shouldExtendBurst = shouldExtendBurst;
const memory_1 = require("./memory");
const text_1 = require("../core/text");
const NOISE_TAGS_RE = /<at\b[^>]*\/?>|\[(?:图片|表情|语音|视频|动画表情|卡片|小程序|转发)\]/gi;
const NOISE_PUNCT_RE = /[\s\p{P}\p{S}]+/gu;
const NOISE_FILLER_RE = /^(?:[?？!！.。~～6哈草艹笑牛ok好行嗯哦啊哇卧槽额呵哦莫确实可以乐典孝急绝]+)$/i;
function stripForNoiseCheck(text) {
    return String(text || '')
        .replace(NOISE_TAGS_RE, '')
        .replace(NOISE_PUNCT_RE, '')
        .trim();
}
/** 过滤不适合新开话题槽的噪声消息（指令、机器人发言、纯表情/图、极短语气词）。 */
function isTopicNoise(record) {
    if (!record)
        return true;
    if (record.command || record.self)
        return true;
    const cleaned = stripForNoiseCheck(record.text || '');
    if (cleaned.length < 2)
        return true;
    if (cleaned.length <= 4 && NOISE_FILLER_RE.test(cleaned))
        return true;
    return false;
}
function extractSlotName(text) {
    const cleaned = String(text || '')
        .replace(/<at\b[^>]*\/?>/gi, '')
        .replace(/@[^\s]+/g, '')
        .replace(/\[(?:图片|表情|语音|视频|动画表情)\]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '')
        .trim();
    return (0, text_1.truncate)(cleaned || '新话题', 10);
}
/** 基于字符二元组的轻量文本相似度（交集 / 较短集合大小）。 */
function textSimilarity(a, b) {
    const ta = (0, memory_1.tokenizeForMatch)(String(a || ''));
    const tb = (0, memory_1.tokenizeForMatch)(String(b || ''));
    if (!ta.size || !tb.size)
        return 0;
    let inter = 0;
    for (const token of ta)
        if (tb.has(token))
            inter += 1;
    return inter / Math.max(1, Math.min(ta.size, tb.size));
}
function keywordOverlap(tokens, keywords) {
    if (!tokens.size || !keywords.size)
        return { inter: 0, ratio: 0 };
    let inter = 0;
    for (const tok of tokens)
        if (keywords.has(tok))
            inter += 1;
    const ratio = inter / Math.max(1, Math.min(tokens.size, keywords.size));
    return { inter, ratio };
}
class EphemeralTopicCache {
    defaultMaxSlots;
    defaultTtlMs;
    maxRecordsPerSlot;
    maxKeywordsPerSlot;
    groups = new Map();
    recordSlotMap = new Map();
    seq = 1;
    constructor(options = {}) {
        this.defaultMaxSlots = Math.max(1, Math.min(8, Number(options.maxSlots ?? 4)));
        this.defaultTtlMs = Math.max(60_000, Number(options.ttlMs ?? 25 * 60_000));
        this.maxRecordsPerSlot = Math.max(5, Number(options.maxRecordsPerSlot ?? 20));
        this.maxKeywordsPerSlot = Math.max(12, Number(options.maxKeywordsPerSlot ?? 60));
    }
    slotsOf(groupKey) {
        let list = this.groups.get(groupKey);
        if (!list) {
            list = [];
            this.groups.set(groupKey, list);
        }
        return list;
    }
    recordMapOf(groupKey) {
        let map = this.recordSlotMap.get(groupKey);
        if (!map) {
            map = new Map();
            this.recordSlotMap.set(groupKey, map);
        }
        return map;
    }
    bindRecord(groupKey, recordId, id, name) {
        const rid = String(recordId || '');
        if (!rid)
            return;
        const map = this.recordMapOf(groupKey);
        map.set(rid, { id, name });
        if (map.size > 200) {
            const oldestKey = map.keys().next().value;
            if (oldestKey !== undefined)
                map.delete(oldestKey);
        }
    }
    /** 清理已过期槽位 */
    pruneExpired(groupKey, now = Date.now(), ttlMs) {
        const list = this.groups.get(groupKey);
        if (!list || !list.length)
            return 0;
        const ttl = Math.max(60_000, Number(ttlMs ?? this.defaultTtlMs));
        const kept = list.filter((slot) => now - slot.lastActiveAt <= ttl);
        const removed = list.length - kept.length;
        if (removed > 0)
            this.groups.set(groupKey, kept);
        return removed;
    }
    /** 将一条未命中长期记忆的消息归入或新开短期新话题缓存槽。 */
    ingest(groupKey, record, now = Date.now(), opts = {}) {
        if (!groupKey || !record) {
            return { slotId: null, slotName: '', created: false, isNoise: false };
        }
        // 命中长期记忆旧池的消息绝不写入新话题缓存池
        if (opts.matchedMemory) {
            return { slotId: null, slotName: '', created: false, isNoise: false };
        }
        if (isTopicNoise(record)) {
            return { slotId: null, slotName: '', created: false, isNoise: true };
        }
        const maxSlots = Math.max(1, Math.min(8, Number(opts.maxSlots ?? this.defaultMaxSlots)));
        this.pruneExpired(groupKey, now, opts.ttlMs);
        const list = this.slotsOf(groupKey);
        const tokens = (0, memory_1.tokenizeForMatch)(String(record.text || ''));
        if (tokens.size < 2) {
            return { slotId: null, slotName: '', created: false, isNoise: true };
        }
        let bestSlot = null;
        let bestScore = 0;
        for (const slot of list) {
            const { inter, ratio } = keywordOverlap(tokens, slot.keywords);
            if (inter >= 3 || (inter >= 2 && ratio >= 0.22)) {
                const score = ratio * 10 + inter;
                if (score > bestScore) {
                    bestScore = score;
                    bestSlot = slot;
                }
            }
        }
        if (bestSlot) {
            const rid = String(record.id || '');
            if (!rid || !bestSlot.records.some((r) => String(r.id || '') === rid)) {
                bestSlot.records.push(record);
                if (bestSlot.records.length > this.maxRecordsPerSlot) {
                    const overflow = bestSlot.records.length - this.maxRecordsPerSlot;
                    bestSlot.records.splice(0, overflow);
                    bestSlot.consumedCount = Math.max(0, bestSlot.consumedCount - overflow);
                }
            }
            bestSlot.userIds.add(String(record.userId || ''));
            for (const tok of tokens) {
                if (bestSlot.keywords.size >= this.maxKeywordsPerSlot)
                    break;
                bestSlot.keywords.add(tok);
            }
            bestSlot.lastActiveAt = now;
            this.bindRecord(groupKey, rid, bestSlot.id, bestSlot.name);
            return { slotId: bestSlot.id, slotName: bestSlot.name, created: false, isNoise: false };
        }
        // 超出槽位上限时按 LRU 淘汰最久未活跃的槽位
        while (list.length >= maxSlots) {
            let oldestIdx = 0;
            for (let i = 1; i < list.length; i += 1) {
                if (list[i].lastActiveAt < list[oldestIdx].lastActiveAt)
                    oldestIdx = i;
            }
            list.splice(oldestIdx, 1);
        }
        const slot = {
            id: `ephemeral:${this.seq++}`,
            name: extractSlotName(record.text || ''),
            keywords: new Set([...tokens].slice(0, this.maxKeywordsPerSlot)),
            records: [record],
            userIds: new Set([String(record.userId || '')]),
            createdAt: now,
            lastActiveAt: now,
            consumedCount: 0,
        };
        list.push(slot);
        this.bindRecord(groupKey, String(record.id || ''), slot.id, slot.name);
        return { slotId: slot.id, slotName: slot.name, created: true, isNoise: false };
    }
    /** 只读查询某条消息所属的新话题槽（先查直接绑定，再做轻量关键词匹配）。 */
    matchSlot(groupKey, record, now = Date.now(), ttlMs) {
        if (!groupKey || !record)
            return null;
        this.pruneExpired(groupKey, now, ttlMs);
        const list = this.groups.get(groupKey);
        if (!list || !list.length)
            return null;
        const rid = String(record.id || '');
        if (rid) {
            const bound = this.recordSlotMap.get(groupKey)?.get(rid);
            if (bound && list.some((s) => s.id === bound.id))
                return { id: bound.id, name: bound.name };
        }
        if (isTopicNoise(record))
            return null;
        const tokens = (0, memory_1.tokenizeForMatch)(String(record.text || ''));
        if (tokens.size < 2)
            return null;
        let best = null;
        let bestScore = 0;
        for (const slot of list) {
            const { inter, ratio } = keywordOverlap(tokens, slot.keywords);
            if (inter >= 3 || (inter >= 2 && ratio >= 0.22)) {
                const score = ratio * 10 + inter;
                if (score > bestScore) {
                    bestScore = score;
                    best = slot;
                }
            }
        }
        return best ? { id: best.id, name: best.name } : null;
    }
    /** 只读列出当前活跃槽位摘要（供调试与测试核验）。 */
    listSlots(groupKey, now = Date.now(), ttlMs) {
        this.pruneExpired(groupKey, now, ttlMs);
        const list = this.groups.get(groupKey) || [];
        return list.map((slot) => ({
            id: slot.id,
            name: slot.name,
            count: slot.records.length,
            lastActiveAt: slot.lastActiveAt,
            consumedCount: slot.consumedCount,
            keywords: [...slot.keywords],
        }));
    }
    /**
     * 单向只读导出达到热度的新话题簇供自动归纳消费。
     * 仅推进 consumedCount 进度，绝不删除或修改槽内消息与关键词。
     */
    exportReadyClusters(groupKey, now = Date.now(), opts = {}) {
        this.pruneExpired(groupKey, now, opts.ttlMs);
        const list = this.groups.get(groupKey);
        if (!list || !list.length)
            return [];
        const minMessages = Math.max(2, Number(opts.minMessages ?? 3));
        const out = [];
        for (const slot of list) {
            if (slot.records.length < minMessages)
                continue;
            if (slot.records.length <= slot.consumedCount)
                continue;
            out.push({
                slotId: slot.id,
                name: slot.name,
                records: [...slot.records],
            });
            slot.consumedCount = slot.records.length;
        }
        return out;
    }
    clear(groupKey) {
        if (groupKey) {
            this.groups.delete(groupKey);
            this.recordSlotMap.delete(groupKey);
            return;
        }
        this.groups.clear();
        this.recordSlotMap.clear();
    }
}
exports.EphemeralTopicCache = EphemeralTopicCache;
/**
 * 触发主动攒批瞬间，回看短窗并结合三项信号锁定主发言人：
 * 1) 发言频次/连发密度；2) 话题相关性；3) 被引用/@ 中心度 + 时间近度。
 */
function selectBurstTarget(input) {
    const windowMs = Math.max(5_000, Number(input.windowMs ?? 60_000));
    const maxScan = Math.max(1, Number(input.maxScan ?? 8));
    const now = Number(input.now) || Date.now();
    const trigger = input.triggerRecord;
    const triggerTopic = String(input.topicId || 'misc');
    const recent = (input.records || [])
        .filter((r) => r && !r.self && !r.command && (now - (Number(r.at) || now)) <= windowMs)
        .slice(-maxScan);
    const pool = recent.length ? recent : [trigger];
    const scores = new Map();
    const names = new Map();
    const addScore = (userId, delta, name) => {
        const uid = String(userId || '');
        if (!uid)
            return;
        scores.set(uid, (scores.get(uid) || 0) + delta);
        if (name)
            names.set(uid, name);
    };
    for (const r of pool) {
        const uid = String(r.userId || '');
        if (!uid)
            continue;
        // 1) 发言频次
        addScore(uid, 2.0, r.name);
        // 2) 话题相关性
        const rTopic = input.tagTopicOf ? String(input.tagTopicOf(r) || 'misc') : 'misc';
        if (triggerTopic !== 'misc' && rTopic === triggerTopic) {
            addScore(uid, 3.0);
        }
        addScore(uid, textSimilarity(r.text || '', trigger.text || '') * 6.0);
        // 3) 时间近度
        const age = Math.max(0, now - (Number(r.at) || now));
        addScore(uid, 2.0 * Math.exp(-age / 25_000));
        // 4) 互动中心度（被他人引用或 @）
        const quotedUid = String(r.quote?.userId || '');
        if (quotedUid && quotedUid !== uid && scores.has(quotedUid)) {
            addScore(quotedUid, 2.5);
        }
        for (const m of r.mentions || []) {
            const mUid = String(m || '');
            if (mUid && mUid !== uid && scores.has(mUid))
                addScore(mUid, 2.0);
        }
    }
    let lockedUserId = String(trigger.userId || '');
    let bestScore = scores.get(lockedUserId) ?? -1;
    for (const [uid, sc] of scores.entries()) {
        if (sc > bestScore) {
            bestScore = sc;
            lockedUserId = uid;
        }
    }
    const lockedUserName = names.get(lockedUserId) || trigger.name || lockedUserId;
    const anchorTexts = pool
        .filter((r) => {
        if (!r.text || !r.text.trim())
            return false;
        if (String(r.userId) === lockedUserId)
            return true;
        if (triggerTopic !== 'misc' && input.tagTopicOf && input.tagTopicOf(r) === triggerTopic)
            return true;
        return false;
    })
        .slice(-4)
        .map((r) => String(r.text).trim());
    if (!anchorTexts.length && trigger.text?.trim())
        anchorTexts.push(trigger.text.trim());
    return {
        lockedUserId,
        lockedUserName,
        topicId: triggerTopic,
        topicName: String(input.topicName || '杂聊'),
        anchorTexts,
        score: Math.max(0, bestScore),
    };
}
/** 判定攒批等待期间新到的一条消息是否应续期等待窗口（兼容单人连发与同话题双人对聊）。 */
function shouldExtendBurst(input) {
    const { record, lockedUserId, topicId, recordTopicId, anchorTexts } = input;
    if (!record || record.self || record.command) {
        return { extend: false, reason: 'ignore' };
    }
    const uid = String(record.userId || '');
    if (lockedUserId && uid === String(lockedUserId)) {
        return { extend: true, reason: 'locked-user' };
    }
    if (lockedUserId && (String(record.quote?.userId || '') === String(lockedUserId)
        || (Array.isArray(record.mentions) && record.mentions.map(String).includes(String(lockedUserId))))) {
        return { extend: true, reason: 'reply-to-locked' };
    }
    if (!isTopicNoise(record) && topicId && topicId !== 'misc' && recordTopicId === topicId) {
        return { extend: true, reason: 'same-topic' };
    }
    if (!isTopicNoise(record) && (anchorTexts || []).some((t) => textSimilarity(t, record.text || '') >= 0.28)) {
        return { extend: true, reason: 'similar-text' };
    }
    return { extend: false, reason: 'unrelated' };
}
