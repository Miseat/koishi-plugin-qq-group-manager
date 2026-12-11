/**
 * 跨协议群管动作兼容层（Koishi/Satori 标准优先 → OneBot 11 → raw action）。
 *
 * 设计要点：
 * - 不硬编码任何具体协议端名字（NapCat / LLOneBot / Lagrange / Snowluma / Neronet / Satori 通用）；
 * - 任一通道返回 1404（API 未实现）或方法不存在时自动切换下一个候选通道；
 * - 按 `platform:selfId` + 动作名缓存命中的通道，后续直接命中不重复试错；
 * - 所有通道均报 1404 时返回明确的可读提示，避免误判为“权限不足或 QQ 号错误”。
 */
export interface GuildActionResult {
    ok: boolean;
    via?: string;
    unsupported1404?: boolean;
    error?: string;
}
export interface GroupMemberHit {
    userId: string;
    nickname: string;
    card: string;
    role: string;
}
export declare function isApiNotFound1404(error: any): boolean;
/** 通用禁言/解禁（durationSeconds=0 表示解禁）。 */
export declare function execGuildMute(session: any, groupId: string | number, userId: string | number, durationSeconds: number, reason?: string): Promise<GuildActionResult>;
/** 通用踢人。 */
export declare function execGuildKick(session: any, groupId: string | number, userId: string | number, rejectAddRequest?: boolean): Promise<GuildActionResult>;
/** 通用撤回消息。 */
export declare function execDeleteMessage(session: any, channelId: string, messageId: string): Promise<GuildActionResult>;
/** 通用拉取群成员列表（Satori → OneBot 11 → raw action）。 */
export declare function fetchGroupMembers(session: any, groupId: string | number): Promise<{
    ok: boolean;
    members: GroupMemberHit[];
    error?: string;
}>;
/** 按昵称、群名片或 QQ 号模糊查找群成员。 */
export declare function filterGroupMembers(members: GroupMemberHit[], keyword: string, limit?: number): GroupMemberHit[];
/** 仅供测试重置缓存 */
export declare function resetGuildActionCache(): void;
