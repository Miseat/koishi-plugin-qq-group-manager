"use strict";
/**
 * QQ 群互动、信息查询、扩展群管 AI 工具集 + 受控 <at> 渲染解析。
 *
 * 设计要点：
 * - 娱乐互动（react_message / poke_member / send_like）受「娱乐设置」开关控制，并内置防刷屏冷却；
 * - 信息查询（find_group_member / query_group_info）面向全员只读开放；
 * - 群管写操作（send_group_notice / manage_group_extra）仅面向群主/管理员/插件主人开放；
 * - 聚合精简：低频查询与扩展群管分别聚合成 2 个结构化工具，控制总工具数，避免稀释模型注意力。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.createFunCooldownState = createFunCooldownState;
exports.createQqReadTools = createQqReadTools;
exports.createQqFunTools = createQqFunTools;
exports.createQqAdminExtraTools = createQqAdminExtraTools;
exports.protectAtTags = protectAtTags;
exports.restoreAtTags = restoreAtTags;
exports.createSendMessageTool = createSendMessageTool;
exports.parseAtSegments = parseAtSegments;
const guild_actions_1 = require("../../core/guild-actions");
function createFunCooldownState() {
    const lastAt = new Map();
    return {
        checkAndMark(key, cooldownMs, now = Date.now()) {
            const cd = Math.max(0, Number(cooldownMs) || 0);
            if (cd <= 0)
                return { ok: true };
            const prev = lastAt.get(key) || 0;
            if (prev && now - prev < cd) {
                return { ok: false, waitSec: Math.max(1, Math.ceil((cd - (now - prev)) / 1000)) };
            }
            lastAt.set(key, now);
            if (lastAt.size > 500) {
                const oldest = lastAt.keys().next().value;
                if (oldest)
                    lastAt.delete(oldest);
            }
            return { ok: true };
        },
    };
}
function formatNoticesSummary(raw) {
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.notices) ? raw.notices : []);
    return list.slice(0, 8).map((n) => ({
        notice_id: String(n?.notice_id ?? n?.fid ?? ''),
        sender_id: String(n?.sender_id ?? n?.u ?? ''),
        text: String(n?.message?.text ?? n?.msg?.text ?? n?.content ?? n?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 220),
        publish_time: Number(n?.publish_time ?? n?.pubt ?? 0) || undefined,
    }));
}
function formatEssenceSummary(raw) {
    const list = Array.isArray(raw) ? raw : [];
    return list.slice(0, 10).map((item) => {
        const content = Array.isArray(item?.content)
            ? item.content.map((seg) => seg?.data?.text || (seg?.type ? `[${seg.type}]` : '')).join('')
            : String(item?.content || '');
        return {
            message_id: String(item?.message_id ?? ''),
            sender_nick: String(item?.sender_nick ?? ''),
            sender_id: String(item?.sender_id ?? ''),
            operator_nick: String(item?.operator_nick ?? ''),
            content: content.replace(/\s+/g, ' ').trim().slice(0, 160),
        };
    });
}
function formatShutListSummary(raw) {
    const list = Array.isArray(raw) ? raw : [];
    return list.slice(0, 15).map((item) => ({
        user_id: String(item?.uin ?? item?.user_id ?? ''),
        nick: String(item?.cardName ?? item?.nick ?? item?.nickname ?? ''),
        shut_up_time: Number(item?.shutUpTime ?? item?.shut_up_time ?? 0) || 0,
    }));
}
/**
 * 构建全员只读信息查询工具（查群成员 + 聚合查群信息）。
 */
function createQqReadTools(opts) {
    const { session, groupId } = opts;
    const findGroupMember = {
        name: 'find_group_member',
        description: '按昵称、群名片或 QQ 号查找本群成员，返回匹配的真实 QQ 号、群名片和群内角色。当需要艾特某人、戳一戳、查某人信息或管理操作但只知道昵称时，先调用本工具查出真实 QQ 号。',
        parameters: {
            type: 'object',
            properties: {
                keyword: { type: 'string', description: '群名片、昵称或 QQ 号关键词' },
            },
            required: ['keyword'],
        },
        timeoutMs: 6000,
        async execute(args) {
            const kw = String(args?.keyword || '').trim();
            if (!kw)
                return JSON.stringify({ ok: false, error: 'keyword 不能为空' });
            const fetched = await (0, guild_actions_1.fetchGroupMembers)(session, groupId);
            if (!fetched.ok)
                return JSON.stringify({ ok: false, error: fetched.error });
            const hits = (0, guild_actions_1.filterGroupMembers)(fetched.members, kw, 8);
            if (!hits.length) {
                return JSON.stringify({ ok: true, count: 0, members: [], hint: `群里未找到匹配「${kw}」的成员` });
            }
            return JSON.stringify({ ok: true, count: hits.length, members: hits });
        },
    };
    const queryGroupInfo = {
        name: 'query_group_info',
        description: '查询本群的只读信息：群基本信息(info)、群公告(notices)、精华消息(essence)、当前禁言列表(shut_list)、群荣誉/龙王(honor)、指定成员详情(member_detail)。',
        parameters: {
            type: 'object',
            properties: {
                type: {
                    type: 'string',
                    enum: ['info', 'notices', 'essence', 'shut_list', 'honor', 'member_detail'],
                    description: '查询类型：info=群信息，notices=群公告，essence=精华消息，shut_list=当前禁言列表，honor=群荣誉(龙王等)，member_detail=指定成员详情',
                },
                target_qq: {
                    type: 'string',
                    description: '仅当 type=member_detail 时必填：目标成员 QQ 号',
                },
            },
            required: ['type'],
        },
        timeoutMs: 6000,
        async execute(args) {
            const type = String(args?.type || '').trim();
            if (type === 'info') {
                const res = await (0, guild_actions_1.fetchGroupInfo)(session, groupId);
                if (!res.ok)
                    return JSON.stringify({ ok: false, error: res.error });
                const d = res.data || {};
                return JSON.stringify({
                    ok: true,
                    type,
                    group_id: String(d.group_id ?? d.id ?? groupId),
                    group_name: String(d.group_name ?? d.name ?? ''),
                    member_count: Number(d.member_count ?? 0) || undefined,
                    max_member_count: Number(d.max_member_count ?? 0) || undefined,
                });
            }
            if (type === 'notices') {
                const res = await (0, guild_actions_1.fetchGroupNotices)(session, groupId);
                if (!res.ok)
                    return JSON.stringify({ ok: false, error: res.error });
                const items = formatNoticesSummary(res.data);
                return JSON.stringify({ ok: true, type, count: items.length, notices: items });
            }
            if (type === 'essence') {
                const res = await (0, guild_actions_1.fetchEssenceMessages)(session, groupId);
                if (!res.ok)
                    return JSON.stringify({ ok: false, error: res.error });
                const items = formatEssenceSummary(res.data);
                return JSON.stringify({ ok: true, type, count: items.length, essence: items });
            }
            if (type === 'shut_list') {
                const res = await (0, guild_actions_1.fetchGroupShutList)(session, groupId);
                if (!res.ok)
                    return JSON.stringify({ ok: false, error: res.error });
                const items = formatShutListSummary(res.data);
                return JSON.stringify({ ok: true, type, count: items.length, shut_list: items });
            }
            if (type === 'honor') {
                const res = await (0, guild_actions_1.fetchGroupHonorInfo)(session, groupId, 'all');
                if (!res.ok)
                    return JSON.stringify({ ok: false, error: res.error });
                const d = res.data || {};
                return JSON.stringify({
                    ok: true,
                    type,
                    talkative: d.current_talkative || null,
                    legend: Array.isArray(d.legend_list) ? d.legend_list.slice(0, 5) : [],
                    strong_newbie: Array.isArray(d.strong_newbie_list) ? d.strong_newbie_list.slice(0, 5) : [],
                    emotion: Array.isArray(d.emotion_list) ? d.emotion_list.slice(0, 5) : [],
                });
            }
            if (type === 'member_detail') {
                const target = String(args?.target_qq || '').replace(/\D/g, '');
                if (!target)
                    return JSON.stringify({ ok: false, error: '查询 member_detail 时必须提供 target_qq' });
                const res = await (0, guild_actions_1.fetchGroupMemberInfo)(session, groupId, target);
                if (!res.ok)
                    return JSON.stringify({ ok: false, error: res.error });
                const d = res.data || {};
                return JSON.stringify({
                    ok: true,
                    type,
                    user_id: String(d.user_id ?? d.user?.id ?? target),
                    nickname: String(d.nickname ?? d.user?.name ?? ''),
                    card: String(d.card ?? d.nick ?? ''),
                    role: String(d.role ?? 'member'),
                    title: String(d.title ?? ''),
                    level: String(d.level ?? ''),
                    join_time: Number(d.join_time ?? 0) || undefined,
                    last_sent_time: Number(d.last_sent_time ?? 0) || undefined,
                });
            }
            return JSON.stringify({ ok: false, error: `未知查询类型: ${type}` });
        },
    };
    return [findGroupMember, queryGroupInfo];
}
/**
 * 构建群娱乐互动工具（受「娱乐设置」开关控制）：贴表情、戳一戳、点赞。
 */
function createQqFunTools(opts) {
    if (!opts.enableFunInteraction)
        return [];
    const { session, groupId } = opts;
    const cd = opts.cooldown || createFunCooldownState();
    const cooldownMs = Math.max(0, Number(opts.funCooldownMs ?? 15000));
    const reactMessage = {
        name: 'react_message',
        description: '给群内某条消息贴表情回应（或取消贴表情）。当对方要求贴表情，或聊天氛围很契合（如点赞、哈哈大笑、吃瓜、狗头、爱心、震惊等）时可自然使用；贴什么表情由你根据语境或对方要求决定。',
        parameters: {
            type: 'object',
            properties: {
                message_id: {
                    type: 'string',
                    description: '目标消息 ID（从上下文 [id=...] 读取；不填则默认贴到当前消息或被引用的消息上）',
                },
                emoji: {
                    type: 'string',
                    description: '表情名（如 赞、爱心、大笑、笑哭、狗头、吃瓜、震惊、流泪、鼓掌、OK、贴贴、问号、666、滑稽、火、庆祝）或数字 QQ 表情 ID',
                },
                set: {
                    type: 'boolean',
                    description: 'true 表示贴上表情（默认），false 表示取消贴表情',
                },
            },
            required: ['emoji'],
        },
        timeoutMs: 5000,
        async execute(args) {
            const emoji = String(args?.emoji ?? '').trim();
            const mid = String(args?.message_id || opts.defaultMessageId || session?.quote?.id || session?.messageId || '').trim();
            const set = args?.set !== false;
            if (!emoji)
                return JSON.stringify({ ok: false, error: '缺少 emoji 参数' });
            if (!mid)
                return JSON.stringify({ ok: false, error: '未找到可贴表情的 message_id' });
            const check = cd.checkAndMark(`${groupId}:react:${mid}:${emoji}`, Math.min(cooldownMs, 5000));
            if (!check.ok)
                return JSON.stringify({ ok: false, error: `贴表情冷却中，请 ${check.waitSec} 秒后再试` });
            const res = await (0, guild_actions_1.execMessageReaction)(session, groupId, mid, emoji, set);
            return JSON.stringify({
                ok: res.ok,
                emoji_id: res.emojiId,
                message_id: mid,
                via: res.via,
                error: res.error,
            });
        },
    };
    const pokeMember = {
        name: 'poke_member',
        description: '在群里戳一戳指定成员（互动娱乐）。当对方让你戳某人、或开玩笑互动很合适时调用。',
        parameters: {
            type: 'object',
            properties: {
                target_qq: { type: 'string', description: '目标成员 QQ 号（从上下文 #QQ号 读取，或先用 find_group_member 查询）' },
            },
            required: ['target_qq'],
        },
        timeoutMs: 5000,
        async execute(args) {
            const target = String(args?.target_qq || '').replace(/\D/g, '');
            if (!target)
                return JSON.stringify({ ok: false, error: '缺少有效的 target_qq' });
            const check = cd.checkAndMark(`${groupId}:poke:${target}`, cooldownMs);
            if (!check.ok)
                return JSON.stringify({ ok: false, error: `戳一戳冷却中，请 ${check.waitSec} 秒后再试` });
            const res = await (0, guild_actions_1.execGroupPoke)(session, groupId, target);
            return JSON.stringify({ ok: res.ok, target_qq: target, via: res.via, error: res.error });
        },
    };
    const sendLike = {
        name: 'send_like',
        description: '给指定成员的 QQ 资料卡点赞（每次 1~5 下，互动娱乐）。',
        parameters: {
            type: 'object',
            properties: {
                target_qq: { type: 'string', description: '目标成员 QQ 号' },
                times: { type: 'integer', description: '点赞次数（1~5，默认 1）' },
            },
            required: ['target_qq'],
        },
        timeoutMs: 5000,
        async execute(args) {
            const target = String(args?.target_qq || '').replace(/\D/g, '');
            const times = Math.max(1, Math.min(5, Math.floor(Number(args?.times) || 1)));
            if (!target)
                return JSON.stringify({ ok: false, error: '缺少有效的 target_qq' });
            const check = cd.checkAndMark(`${groupId}:like:${target}`, Math.max(cooldownMs, 30000));
            if (!check.ok)
                return JSON.stringify({ ok: false, error: `点赞冷却中，请 ${check.waitSec} 秒后再试` });
            const res = await (0, guild_actions_1.execSendLike)(session, target, times);
            return JSON.stringify({ ok: res.ok, target_qq: target, times, via: res.via, error: res.error });
        },
    };
    return [reactMessage, pokeMember, sendLike];
}
/**
 * 构建扩展群管写操作工具（仅群主/管理员/插件主人）：发群公告 + 聚合扩展群管。
 */
function createQqAdminExtraTools(opts) {
    if (!opts.isAdmin)
        return [];
    const { session, groupId, dryRun } = opts;
    const sendGroupNotice = {
        name: 'send_group_notice',
        description: '发布一条群公告。仅在群主/管理员/插件主人明确要求发公告时调用。',
        parameters: {
            type: 'object',
            properties: {
                content: { type: 'string', description: '公告正文内容' },
                image: { type: 'string', description: '可选：公告配图 URL' },
            },
            required: ['content'],
        },
        timeoutMs: 8000,
        async execute(args) {
            const content = String(args?.content || '').trim();
            const image = String(args?.image || '').trim();
            if (!content)
                return JSON.stringify({ ok: false, error: '公告内容不能为空' });
            if (dryRun) {
                return JSON.stringify({ ok: true, dryRun: true, message: `演练模式：已模拟发布群公告（${content.slice(0, 40)}）` });
            }
            const res = await (0, guild_actions_1.execSendGroupNotice)(session, groupId, content, image);
            return JSON.stringify({
                ok: res.ok,
                via: res.via,
                message: res.ok ? '群公告已发布' : (res.error || '发布群公告失败'),
                error: res.error,
            });
        },
    };
    const manageGroupExtra = {
        name: 'manage_group_extra',
        description: '执行扩展群管操作（仅管理员可用）：全体禁言开关(whole_ban)、设精华(set_essence)、删精华(del_essence)、改群名片(set_card)、改群名(set_name)、设专属头衔(set_title)。',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['whole_ban', 'set_essence', 'del_essence', 'set_card', 'set_name', 'set_title'],
                    description: '操作类型',
                },
                enable: { type: 'boolean', description: '仅 whole_ban 使用：true 开启全体禁言，false 解除全体禁言' },
                message_id: { type: 'string', description: '仅 set_essence / del_essence 使用：目标消息 ID' },
                target_qq: { type: 'string', description: '仅 set_card / set_title 使用：目标成员 QQ 号' },
                value: { type: 'string', description: 'set_card 时为新群名片（留空清空），set_name 时为新群名，set_title 时为新头衔' },
            },
            required: ['action'],
        },
        timeoutMs: 8000,
        async execute(args) {
            const action = String(args?.action || '').trim();
            if (action === 'whole_ban') {
                const enable = args?.enable !== false;
                if (dryRun)
                    return JSON.stringify({ ok: true, dryRun: true, message: `演练模式：已模拟${enable ? '开启' : '解除'}全体禁言` });
                const res = await (0, guild_actions_1.execGroupWholeBan)(session, groupId, enable);
                return JSON.stringify({ ok: res.ok, via: res.via, message: res.ok ? (enable ? '已开启全体禁言' : '已解除全体禁言') : res.error, error: res.error });
            }
            if (action === 'set_essence' || action === 'del_essence') {
                const mid = String(args?.message_id || session?.quote?.id || '').trim();
                if (!mid)
                    return JSON.stringify({ ok: false, error: '缺少 message_id' });
                const add = action === 'set_essence';
                if (dryRun)
                    return JSON.stringify({ ok: true, dryRun: true, message: `演练模式：已模拟${add ? '设为' : '移出'}精华消息` });
                const res = await (0, guild_actions_1.execEssenceMessage)(session, mid, add);
                return JSON.stringify({ ok: res.ok, via: res.via, message: res.ok ? (add ? '已设为精华消息' : '已移出精华消息') : res.error, error: res.error });
            }
            if (action === 'set_card') {
                const target = String(args?.target_qq || '').replace(/\D/g, '');
                if (!target)
                    return JSON.stringify({ ok: false, error: '缺少有效的 target_qq' });
                const card = String(args?.value ?? '').trim();
                if (dryRun)
                    return JSON.stringify({ ok: true, dryRun: true, message: `演练模式：已模拟修改 ${target} 群名片为「${card}」` });
                const res = await (0, guild_actions_1.execSetGroupCard)(session, groupId, target, card);
                return JSON.stringify({ ok: res.ok, via: res.via, message: res.ok ? (card ? `已将 ${target} 群名片修改为「${card}」` : `已清空 ${target} 的群名片`) : res.error, error: res.error });
            }
            if (action === 'set_name') {
                const name = String(args?.value || '').trim();
                if (!name)
                    return JSON.stringify({ ok: false, error: '新群名不能为空' });
                if (dryRun)
                    return JSON.stringify({ ok: true, dryRun: true, message: `演练模式：已模拟修改群名为「${name}」` });
                const res = await (0, guild_actions_1.execSetGroupName)(session, groupId, name);
                return JSON.stringify({ ok: res.ok, via: res.via, message: res.ok ? `已将群名修改为「${name}」` : res.error, error: res.error });
            }
            if (action === 'set_title') {
                const target = String(args?.target_qq || '').replace(/\D/g, '');
                if (!target)
                    return JSON.stringify({ ok: false, error: '缺少有效的 target_qq' });
                const title = String(args?.value ?? '').trim();
                if (dryRun)
                    return JSON.stringify({ ok: true, dryRun: true, message: `演练模式：已模拟设置 ${target} 头衔为「${title}」` });
                const res = await (0, guild_actions_1.execSetGroupSpecialTitle)(session, groupId, target, title);
                return JSON.stringify({ ok: res.ok, via: res.via, message: res.ok ? `已设置 ${target} 的头衔为「${title}」` : res.error, error: res.error });
            }
            return JSON.stringify({ ok: false, error: `未知扩展群管操作: ${action}` });
        },
    };
    return [sendGroupNotice, manageGroupExtra];
}
const AT_TAG_RE = /<at\s+(?:(?:qq|id)\s*=\s*["']?(\d{4,15}|all)["']?|(all))\s*\/?>/gi;
/**
 * 将正文中的合法 `<at .../>` 替换为纯字母数字占位符，防止外部风格插件的
 * `<[^>]+>` 或 Markdown `[*_~`]` 过滤误删 `@` 标签。
 */
function protectAtTags(text) {
    const tokens = new Map();
    let idx = 0;
    AT_TAG_RE.lastIndex = 0;
    const masked = String(text || '').replace(AT_TAG_RE, (full) => {
        const key = `QQGMATTOKEN${idx}Z`;
        idx += 1;
        tokens.set(key, full);
        return key;
    });
    return { masked, tokens };
}
/** 还原 `protectAtTags` 替换的 `<at .../>` 占位符。 */
function restoreAtTags(text, tokens) {
    let out = String(text || '');
    if (!out || !tokens.size)
        return out;
    for (const [key, original] of tokens.entries()) {
        out = out.split(key).join(original);
    }
    return out;
}
/**
 * 构建 `send_message` 发消息工具：
 * 允许模型在需要拆分视角、连续补充、分别回复不同消息或结构化艾特群友时主动发送消息。
 */
function createSendMessageTool(opts) {
    const maxCalls = Math.max(1, Math.min(5, Number(opts.maxCalls ?? 3)));
    const pauseMs = Math.max(0, Number(opts.pauseMs ?? 900));
    const preferToolMode = opts.preferToolMode === true;
    const sentTexts = [];
    const tool = {
        name: 'send_message',
        description: preferToolMode
            ? `向当前群发送消息的主工具。针对整段聊天自然插话时可不传 reply_to_message_id；有明确单句指代时传对应 reply_to_message_id，未传时系统也会按回复相关性判断是否补引用；想拆成 2~3 句自然对聊或同时回应不同群友时，可在同一轮连续调用多次（单轮最多 ${maxCalls} 次）。调用成功后本轮即完成发言，无需额外回复正文。`
            : `立即向当前群发送一条消息（支持结构化艾特群友与指定引用）。适合需要真正 @ 某人、一句话没说完想换个角度再补充一句、或同时回复不同人的场景；单轮最多调用 ${maxCalls} 次。日常普通一句回复直接输出正文即可，不必每次都调本工具；若本轮已通过本工具把想说的话发完，最后直接输出 <pass/> 结束，避免重复发言。`,
        terminal: preferToolMode ? true : undefined,
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string', description: '要发到群里的消息正文（口语自然，不要解释）' },
                at_qqs: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '可选：要真正艾特的 QQ 号列表（从上下文 #QQ号 或 find_group_member 获取，严禁编造；管理员可传 "all" 艾特全体）',
                },
                reply_to_message_id: {
                    type: 'string',
                    description: '可选：要引用的某条实质消息 ID（从上下文 [id=...] 读取）；仅在明确针对某一句具体内容或图片回复时填写，严禁填写纯 [表情] 或水句的 ID；针对整段话接话时留空。',
                },
            },
            required: ['text'],
        },
        timeoutMs: 8000,
        async execute(args) {
            if (sentTexts.length >= maxCalls) {
                return JSON.stringify({ ok: false, error: `本轮已达到最多发送 ${maxCalls} 条消息的上限，请直接输出 <pass/> 结束。` });
            }
            const rawText = String(args?.text || '').trim();
            if (!rawText) {
                return JSON.stringify({ ok: false, error: 'text 不能为空' });
            }
            const atList = Array.isArray(args?.at_qqs) ? args.at_qqs : [];
            const atPrefix = [];
            for (const item of atList.slice(0, 5)) {
                const s = String(item || '').trim().toLowerCase();
                if (s === 'all') {
                    if (opts.allowAtAll)
                        atPrefix.push('<at all/>');
                }
                else {
                    const digits = s.replace(/\D/g, '');
                    if (digits.length >= 4 && digits.length <= 15) {
                        atPrefix.push(`<at qq="${digits}"/>`);
                    }
                }
            }
            const combined = atPrefix.length ? `${atPrefix.join(' ')} ${rawText}` : rawText;
            const quoteId = String(args?.reply_to_message_id || '').trim() || undefined;
            if (sentTexts.length > 0 && pauseMs > 0) {
                const jitter = Math.round(Math.random() * 500);
                await new Promise((r) => setTimeout(r, pauseMs + jitter));
            }
            const res = await opts.deliver({
                text: combined,
                quoteId,
                allowAtAll: opts.allowAtAll,
            });
            if (!res.ok) {
                return JSON.stringify({ ok: false, error: res.error || '发送失败' });
            }
            sentTexts.push(res.sentText || combined);
            return JSON.stringify({
                ok: true,
                sent_count: sentTexts.length,
                remaining: Math.max(0, maxCalls - sentTexts.length),
            });
        },
    };
    return {
        tool,
        getSentCount: () => sentTexts.length,
        getSentTexts: () => [...sentTexts],
    };
}
/**
 * 将 AI 回复中的受控 `<at qq="123456"/>` / `<at all/>` 标签拆分为可渲染片段。
 * 非管理员场景自动剥离 `@all`，防止提示词注入触发全体艾特。
 */
function parseAtSegments(text, options = {}) {
    const raw = String(text || '');
    if (!raw)
        return [];
    const allowAtAll = Boolean(options.allowAtAll);
    const segments = [];
    let lastIndex = 0;
    let match;
    AT_TAG_RE.lastIndex = 0;
    while ((match = AT_TAG_RE.exec(raw)) !== null) {
        if (match.index > lastIndex) {
            const before = raw.slice(lastIndex, match.index);
            if (before)
                segments.push({ type: 'text', text: before });
        }
        const target = String(match[1] || match[2] || '').trim().toLowerCase();
        if (target === 'all') {
            if (allowAtAll) {
                segments.push({ type: 'at', id: 'all' });
            }
        }
        else if (/^\d{4,15}$/.test(target)) {
            segments.push({ type: 'at', id: target });
        }
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < raw.length) {
        const tail = raw.slice(lastIndex);
        if (tail)
            segments.push({ type: 'text', text: tail });
    }
    // 合并相邻纯文本片段，保持整洁
    const merged = [];
    for (const seg of segments) {
        const prev = merged[merged.length - 1];
        if (seg.type === 'text' && prev && prev.type === 'text') {
            prev.text += seg.text;
        }
        else {
            merged.push(seg);
        }
    }
    return merged;
}
