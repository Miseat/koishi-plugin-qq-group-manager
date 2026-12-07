/**
 * 分群规则兼容层。
 *
 * 现行配置是扁平结构：
 *   { guildId, enableAiReply, bannedWords, blockCardMessage, ... }
 *
 * 兼容早期尝试过的嵌套写法 { guildId, ai: {...}, words: {...}, moderation: {...} }，
 * 运行时统一拍平后再读，旧配置不需要迁移。
 */
/** 把旧嵌套规则拍平成扁平结构；扁平字段仍然生效。 */
export declare function normalizeGroupRule(rule: any): any;
/** 按群号查找并拍平规则；找不到返回 null。 */
export declare function findGroupRule(rules: any, guildId: string, normalizeId?: (value: any) => string): any;
