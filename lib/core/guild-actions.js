"use strict";
/**
 * 跨协议群管动作兼容层（Koishi/Satori 标准优先 → OneBot 11 → raw action）。
 *
 * 设计要点：
 * - 不硬编码任何具体协议端名字（NapCat / LLOneBot / Lagrange / Snowluma / Neronet / Satori 通用）；
 * - 任一通道返回 1404（API 未实现）或方法不存在时自动切换下一个候选通道；
 * - 按 `platform:selfId` + 动作名缓存命中的通道，后续直接命中不重复试错；
 * - 所有通道均报 1404 时返回明确的可读提示，避免误判为“权限不足或 QQ 号错误”。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.isApiNotFound1404 = isApiNotFound1404;
exports.execGuildMute = execGuildMute;
exports.execGuildKick = execGuildKick;
exports.execDeleteMessage = execDeleteMessage;
exports.fetchGroupMembers = fetchGroupMembers;
exports.filterGroupMembers = filterGroupMembers;
exports.resetGuildActionCache = resetGuildActionCache;
const preferredChannel = new Map();
function isApiNotFound1404(error) {
    const code = Number(error?.retcode ?? error?.code ?? error?.status ?? 0);
    if (code === 1404 || code === 404)
        return true;
    const text = String(error?.message || error || '');
    return /\b1404\b|api\s*not\s*found|not\s*implemented|unsupported\s*action|未知\s*api|不支持的接口/i.test(text);
}
function botKey(session, action) {
    const platform = String(session?.platform || 'unknown');
    const selfId = String(session?.bot?.selfId || 'default');
    return `${platform}:${selfId}:${action}`;
}
async function runFallbackChain(session, action, candidates) {
    const key = botKey(session, action);
    const cached = preferredChannel.get(key);
    const ordered = cached
        ? [...candidates.filter((c) => c.name === cached), ...candidates.filter((c) => c.name !== cached)]
        : candidates;
    let saw1404 = false;
    let lastError = '';
    let tried = 0;
    for (const cand of ordered) {
        if (!cand.available())
            continue;
        tried += 1;
        try {
            await cand.run();
            preferredChannel.set(key, cand.name);
            return { ok: true, via: cand.name };
        }
        catch (error) {
            if (isApiNotFound1404(error)) {
                saw1404 = true;
                if (preferredChannel.get(key) === cand.name)
                    preferredChannel.delete(key);
                lastError = String(error?.message || error || '1404');
                continue;
            }
            // 非 1404（例如权限不足、目标不在群里、网络超时等）直接返回真实错误，不再盲目乱试
            return { ok: false, via: cand.name, error: String(error?.message || error || 'unknown') };
        }
    }
    if (saw1404 || tried === 0) {
        return {
            ok: false,
            unsupported1404: true,
            error: tried === 0
                ? '当前适配器未暴露该群管接口。'
                : `当前协议端不支持该群管接口（1404），请检查协议端是否开放对应 API。`,
        };
    }
    return { ok: false, error: lastError || '执行失败' };
}
/** 通用禁言/解禁（durationSeconds=0 表示解禁）。 */
async function execGuildMute(session, groupId, userId, durationSeconds, reason = '') {
    const bot = session?.bot;
    const internal = bot?.internal;
    const gidStr = String(groupId);
    const uidStr = String(userId);
    const gidNum = Number(groupId);
    const uidNum = Number(userId);
    const sec = Math.max(0, Math.floor(Number(durationSeconds) || 0));
    return runFallbackChain(session, 'mute', [
        {
            name: 'satori:muteGuildMember',
            available: () => typeof bot?.muteGuildMember === 'function',
            run: async () => {
                await bot.muteGuildMember(gidStr, uidStr, sec * 1000, reason || undefined);
            },
        },
        {
            name: 'onebot:setGroupBan',
            available: () => typeof internal?.setGroupBan === 'function' && Number.isFinite(gidNum) && Number.isFinite(uidNum),
            run: async () => {
                await internal.setGroupBan(gidNum, uidNum, sec);
            },
        },
        {
            name: 'onebot:raw:set_group_ban',
            available: () => typeof internal?._request === 'function' && Number.isFinite(gidNum) && Number.isFinite(uidNum),
            run: async () => {
                await internal._request('set_group_ban', { group_id: gidNum, user_id: uidNum, duration: sec });
            },
        },
    ]);
}
/** 通用踢人。 */
async function execGuildKick(session, groupId, userId, rejectAddRequest = false) {
    const bot = session?.bot;
    const internal = bot?.internal;
    const gidStr = String(groupId);
    const uidStr = String(userId);
    const gidNum = Number(groupId);
    const uidNum = Number(userId);
    return runFallbackChain(session, 'kick', [
        {
            name: 'satori:kickGuildMember',
            available: () => typeof bot?.kickGuildMember === 'function',
            run: async () => {
                await bot.kickGuildMember(gidStr, uidStr, Boolean(rejectAddRequest));
            },
        },
        {
            name: 'onebot:setGroupKick',
            available: () => typeof internal?.setGroupKick === 'function' && Number.isFinite(gidNum) && Number.isFinite(uidNum),
            run: async () => {
                await internal.setGroupKick(gidNum, uidNum, Boolean(rejectAddRequest));
            },
        },
        {
            name: 'onebot:raw:set_group_kick',
            available: () => typeof internal?._request === 'function' && Number.isFinite(gidNum) && Number.isFinite(uidNum),
            run: async () => {
                await internal._request('set_group_kick', {
                    group_id: gidNum,
                    user_id: uidNum,
                    reject_add_request: Boolean(rejectAddRequest),
                });
            },
        },
    ]);
}
/** 通用撤回消息。 */
async function execDeleteMessage(session, channelId, messageId) {
    const bot = session?.bot;
    const internal = bot?.internal;
    const ch = String(channelId || session?.channelId || session?.guildId || '');
    const mid = String(messageId || '');
    return runFallbackChain(session, 'delete', [
        {
            name: 'satori:deleteMessage',
            available: () => typeof bot?.deleteMessage === 'function' && Boolean(ch && mid),
            run: async () => {
                await bot.deleteMessage(ch, mid);
            },
        },
        {
            name: 'onebot:deleteMsg',
            available: () => typeof internal?.deleteMsg === 'function' && Boolean(mid),
            run: async () => {
                await internal.deleteMsg(mid);
            },
        },
        {
            name: 'onebot:raw:delete_msg',
            available: () => typeof internal?._request === 'function' && Boolean(mid),
            run: async () => {
                await internal._request('delete_msg', { message_id: mid });
            },
        },
    ]);
}
function normalizeMember(raw) {
    const userId = String(raw?.user?.id ?? raw?.user_id ?? raw?.userId ?? raw?.id ?? '').trim();
    if (!userId)
        return null;
    const nickname = String(raw?.user?.nick ?? raw?.user?.name ?? raw?.nickname ?? raw?.name ?? '').trim();
    const card = String(raw?.nick ?? raw?.card ?? '').trim();
    const roles = Array.isArray(raw?.roles) ? raw.roles.map(String) : [];
    const roleRaw = String(raw?.role || (roles.includes('owner') ? 'owner' : roles.includes('admin') ? 'admin' : 'member')).toLowerCase();
    return { userId, nickname, card, role: roleRaw || 'member' };
}
/** 通用拉取群成员列表（Satori → OneBot 11 → raw action）。 */
async function fetchGroupMembers(session, groupId) {
    const bot = session?.bot;
    const internal = bot?.internal;
    const gidStr = String(groupId);
    const gidNum = Number(groupId);
    const getters = [
        {
            name: 'satori:getGuildMemberList',
            available: () => typeof bot?.getGuildMemberList === 'function',
            run: async () => bot.getGuildMemberList(gidStr),
        },
        {
            name: 'onebot:getGroupMemberList',
            available: () => typeof internal?.getGroupMemberList === 'function' && Number.isFinite(gidNum),
            run: async () => internal.getGroupMemberList(gidNum),
        },
        {
            name: 'onebot:raw:get_group_member_list',
            available: () => typeof internal?._request === 'function' && Number.isFinite(gidNum),
            run: async () => internal._request('get_group_member_list', { group_id: gidNum }),
        },
    ];
    let saw1404 = false;
    let lastError = '';
    for (const getter of getters) {
        if (!getter.available())
            continue;
        try {
            const res = await getter.run();
            const rawList = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : []);
            const members = rawList.map(normalizeMember).filter((m) => Boolean(m));
            if (members.length)
                return { ok: true, members };
        }
        catch (error) {
            if (isApiNotFound1404(error)) {
                saw1404 = true;
                lastError = String(error?.message || error || '1404');
                continue;
            }
            lastError = String(error?.message || error || 'error');
        }
    }
    return {
        ok: false,
        members: [],
        error: saw1404
            ? '当前协议端不支持拉取群成员列表（1404）。'
            : (lastError || '未能获取到群成员列表'),
    };
}
/** 按昵称、群名片或 QQ 号模糊查找群成员。 */
function filterGroupMembers(members, keyword, limit = 8) {
    const q = String(keyword || '').trim().toLowerCase();
    if (!q)
        return members.slice(0, limit);
    const scored = members
        .map((m) => {
        const card = m.card.toLowerCase();
        const nick = m.nickname.toLowerCase();
        const uid = m.userId.toLowerCase();
        let score = 0;
        if (uid === q || card === q || nick === q)
            score = 100;
        else if (card.startsWith(q) || nick.startsWith(q))
            score = 70;
        else if (card.includes(q) || nick.includes(q) || uid.includes(q))
            score = 40;
        return { m, score };
    })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((item) => item.m);
}
/** 仅供测试重置缓存 */
function resetGuildActionCache() {
    preferredChannel.clear();
}
