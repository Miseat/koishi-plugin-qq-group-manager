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
/**
 * 统一的 OneBot 11 raw action 调用器。
 *
 * 关键点：koishi-plugin-adapter-onebot 的 `internal._request()` 永远不会因为 `retcode !== 0` 抛异常，
 * 只有 `internal._get()` 会校验 `retcode === 0`；直接调用 `_request()` 时必须主动检查
 * `retcode` 与 `status === 'failed'`，否则所有失败都会被静默吞成成功。
 */
export declare function callOneBotRaw(internal: any, action: string, params?: Record<string, any>): Promise<any>;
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
/** 常用中文/英文表情名 → QQ 系统表情 ID 映射表（也支持直接传数字 ID） */
export declare const EMOJI_NAME_TO_ID: Record<string, string>;
/** 将表情名或数字 ID 解析为 QQ 系统表情 ID；无法识别时返回 null */
export declare function resolveEmojiId(input: string | number): string | null;
/** 通用贴表情（消息回应）。 */
export declare function execMessageReaction(session: any, groupId: string | number, messageId: string, emojiInput: string | number, set?: boolean): Promise<GuildActionResult & {
    emojiId?: string;
}>;
/** 通用群内戳一戳。 */
export declare function execGroupPoke(session: any, groupId: string | number, userId: string | number): Promise<GuildActionResult>;
/** 通用资料卡点赞（times 限制 1~10）。 */
export declare function execSendLike(session: any, userId: string | number, times?: number): Promise<GuildActionResult>;
/** 通用发群公告。 */
export declare function execSendGroupNotice(session: any, groupId: string | number, content: string, image?: string): Promise<GuildActionResult>;
/** 通用全体禁言 / 解除全体禁言。 */
export declare function execGroupWholeBan(session: any, groupId: string | number, enable: boolean): Promise<GuildActionResult>;
/** 通用设/删群精华消息。 */
export declare function execEssenceMessage(session: any, messageId: string, add?: boolean): Promise<GuildActionResult>;
/** 通用修改群名片（card 为空串表示清空群名片）。 */
export declare function execSetGroupCard(session: any, groupId: string | number, userId: string | number, card: string): Promise<GuildActionResult>;
/** 通用修改群名称。 */
export declare function execSetGroupName(session: any, groupId: string | number, groupName: string): Promise<GuildActionResult>;
/** 通用设置群成员专属头衔（通常需要机器人为群主）。 */
export declare function execSetGroupSpecialTitle(session: any, groupId: string | number, userId: string | number, specialTitle: string, duration?: number): Promise<GuildActionResult>;
/** 查询群基本信息。 */
export declare function fetchGroupInfo(session: any, groupId: string | number): Promise<{
    ok: boolean;
    via?: string;
    data?: any;
    unsupported1404?: boolean;
    error?: string;
}>;
/** 查询群公告列表。 */
export declare function fetchGroupNotices(session: any, groupId: string | number): Promise<{
    ok: boolean;
    via?: string;
    data?: any;
    unsupported1404?: boolean;
    error?: string;
}>;
/** 查询群精华消息列表。 */
export declare function fetchEssenceMessages(session: any, groupId: string | number): Promise<{
    ok: boolean;
    via?: string;
    data?: any;
    unsupported1404?: boolean;
    error?: string;
}>;
/** 查询当前群内被禁言成员列表。 */
export declare function fetchGroupShutList(session: any, groupId: string | number): Promise<{
    ok: boolean;
    via?: string;
    data?: any;
    unsupported1404?: boolean;
    error?: string;
}>;
/** 查询群荣誉信息（龙王/群聊之火/快乐源泉等）。 */
export declare function fetchGroupHonorInfo(session: any, groupId: string | number, type?: string): Promise<{
    ok: boolean;
    via?: string;
    data?: any;
    unsupported1404?: boolean;
    error?: string;
}>;
/** 查询指定群成员详情。 */
export declare function fetchGroupMemberInfo(session: any, groupId: string | number, userId: string | number): Promise<{
    ok: boolean;
    via?: string;
    data?: any;
    unsupported1404?: boolean;
    error?: string;
}>;
