"use strict";
/**
 * 分群规则兼容层。
 *
 * 1.7.4 及以前，groupRules 的字段是扁平的：
 *   { guildId, enableAiReply, bannedWords, blockCardMessage, ... }
 *
 * 1.7.5 把它们在界面上拆成三个子分组：
 *   { guildId, ai: {...}, words: {...}, moderation: {...} }
 *
 * 运行时统一拍平后再读，旧配置不需要迁移；新字段为空时不会覆盖旧值。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeGroupRule = normalizeGroupRule;
exports.findGroupRule = findGroupRule;
exports.findAiGroupRule = findAiGroupRule;
function definedOnly(source) {
    const out = {};
    if (!source || typeof source !== 'object')
        return out;
    for (const [key, value] of Object.entries(source)) {
        if (value !== undefined && value !== null && value !== '')
            out[key] = value;
    }
    return out;
}
/** 把新版嵌套规则拍平成旧版扁平结构；旧版字段仍然生效。 */
function normalizeGroupRule(rule) {
    if (!rule || typeof rule !== 'object')
        return null;
    return {
        ...rule,
        ...definedOnly(rule.ai),
        ...definedOnly(rule.words),
        ...definedOnly(rule.moderation),
    };
}
const AI_KEYS = [
    'enableAiReply',
    'aiMessageThreshold',
    'aiRandomReplyProbability',
    'aiPseudoRandom',
    'aiPseudoRandomStep',
    'aiMinReplyIntervalSeconds',
    'aiCooldownNotice',
];
/** 按群号查找并拍平规则；找不到返回 null。 */
function findGroupRule(rules, guildId, normalizeId) {
    const list = Array.isArray(rules) ? rules : [];
    const target = String(guildId ?? '').trim();
    if (!target)
        return null;
    const normalize = typeof normalizeId === 'function' ? normalizeId : (value) => String(value ?? '').trim();
    const rule = list.find((item) => normalize(item?.guildId) === target);
    return normalizeGroupRule(rule);
}
/**
 * 查找 AI 分群规则：
 * 优先 aiGroupRules；找不到时回退到旧版 groupRules 里的 AI 字段。
 */
function findAiGroupRule(aiRules, legacyRules, guildId, normalizeId) {
    const current = findGroupRule(aiRules, guildId, normalizeId);
    if (current)
        return current;
    const legacy = findGroupRule(legacyRules, guildId, normalizeId);
    if (!legacy)
        return null;
    return AI_KEYS.some((key) => legacy[key] !== undefined) ? legacy : null;
}
