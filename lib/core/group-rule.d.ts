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
/** 把新版嵌套规则拍平成旧版扁平结构；旧版字段仍然生效。 */
export declare function normalizeGroupRule(rule: any): any;
/** 按群号查找并拍平规则；找不到返回 null。 */
export declare function findGroupRule(rules: any, guildId: string, normalizeId?: (value: any) => string): any;
/**
 * 查找 AI 分群规则：
 * 优先 aiGroupRules；找不到时回退到旧版 groupRules 里的 AI 字段。
 */
export declare function findAiGroupRule(aiRules: any, legacyRules: any, guildId: string, normalizeId?: (value: any) => string): any;
