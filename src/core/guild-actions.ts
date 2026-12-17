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

const preferredChannel = new Map<string, string>();

export function isApiNotFound1404(error: any): boolean {
  const code = Number(error?.retcode ?? error?.code ?? error?.status ?? 0);
  if (code === 1404 || code === 404) return true;
  const text = String(error?.message || error || '');
  return /\b1404\b|api\s*not\s*found|not\s*implemented|unsupported\s*action|NERONET_ACTION_NOT_SUPPORTED|未知\s*api|不支持的接口/i.test(text);
}

/**
 * 统一的 OneBot 11 raw action 调用器。
 *
 * 关键点：koishi-plugin-adapter-onebot 的 `internal._request()` 永远不会因为 `retcode !== 0` 抛异常，
 * 只有 `internal._get()` 会校验 `retcode === 0`；直接调用 `_request()` 时必须主动检查
 * `retcode` 与 `status === 'failed'`，否则所有失败都会被静默吞成成功。
 */
export async function callOneBotRaw(internal: any, action: string, params: Record<string, any> = {}): Promise<any> {
  if (typeof internal?._request === 'function') {
    const res = await internal._request(action, params);
    if (res && typeof res === 'object') {
      const status = String(res.status || '').toLowerCase();
      const hasRetcode = res.retcode !== undefined && res.retcode !== null;
      const retcode = hasRetcode ? Number(res.retcode) : 0;
      if (status === 'failed' || (hasRetcode && retcode !== 0)) {
        const wording = String(res.wording || res.message || res.msg || '').trim();
        const err: any = new Error(
          `OneBot ${action} failed (retcode=${retcode}${wording ? `, ${wording}` : ''})`,
        );
        err.retcode = retcode;
        err.action = action;
        err.wording = wording;
        throw err;
      }
      return 'data' in res ? res.data : res;
    }
    return res;
  }
  if (typeof internal?._get === 'function') {
    return internal._get(action, params);
  }
  throw new Error(`OneBot adapter missing _request/_get for ${action}`);
}

function hasOneBotRaw(internal: any): boolean {
  return typeof internal?._request === 'function' || typeof internal?._get === 'function';
}

function botKey(session: any, action: string): string {
  const platform = String(session?.platform || 'unknown');
  const selfId = String(session?.bot?.selfId || 'default');
  return `${platform}:${selfId}:${action}`;
}

async function runFallbackChain(
  session: any,
  action: string,
  candidates: Array<{ name: string; available: () => boolean; run: () => Promise<void> }>,
): Promise<GuildActionResult> {
  const key = botKey(session, action);
  const cached = preferredChannel.get(key);
  const ordered = cached
    ? [...candidates.filter((c) => c.name === cached), ...candidates.filter((c) => c.name !== cached)]
    : candidates;

  let saw1404 = false;
  let lastError = '';
  let tried = 0;

  for (const cand of ordered) {
    if (!cand.available()) continue;
    tried += 1;
    try {
      await cand.run();
      preferredChannel.set(key, cand.name);
      return { ok: true, via: cand.name };
    } catch (error: any) {
      if (isApiNotFound1404(error)) {
        saw1404 = true;
        if (preferredChannel.get(key) === cand.name) preferredChannel.delete(key);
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
export async function execGuildMute(
  session: any,
  groupId: string | number,
  userId: string | number,
  durationSeconds: number,
  reason = '',
): Promise<GuildActionResult> {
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
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum) && Number.isFinite(uidNum),
      run: async () => {
        await callOneBotRaw(internal, 'set_group_ban', { group_id: gidNum, user_id: uidNum, duration: sec });
      },
    },
  ]);
}

/** 通用踢人。 */
export async function execGuildKick(
  session: any,
  groupId: string | number,
  userId: string | number,
  rejectAddRequest = false,
): Promise<GuildActionResult> {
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
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum) && Number.isFinite(uidNum),
      run: async () => {
        await callOneBotRaw(internal, 'set_group_kick', {
          group_id: gidNum,
          user_id: uidNum,
          reject_add_request: Boolean(rejectAddRequest),
        });
      },
    },
  ]);
}

/** 通用撤回消息。 */
export async function execDeleteMessage(
  session: any,
  channelId: string,
  messageId: string,
): Promise<GuildActionResult> {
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
      available: () => hasOneBotRaw(internal) && Boolean(mid),
      run: async () => {
        await callOneBotRaw(internal, 'delete_msg', { message_id: mid });
      },
    },
  ]);
}

function normalizeMember(raw: any): GroupMemberHit | null {
  const userId = String(raw?.user?.id ?? raw?.user_id ?? raw?.userId ?? raw?.id ?? '').trim();
  if (!userId) return null;
  const nickname = String(raw?.user?.nick ?? raw?.user?.name ?? raw?.nickname ?? raw?.name ?? '').trim();
  const card = String(raw?.nick ?? raw?.card ?? '').trim();
  const roles: string[] = Array.isArray(raw?.roles) ? raw.roles.map(String) : [];
  const roleRaw = String(raw?.role || (roles.includes('owner') ? 'owner' : roles.includes('admin') ? 'admin' : 'member')).toLowerCase();
  return { userId, nickname, card, role: roleRaw || 'member' };
}

/** 通用拉取群成员列表（Satori → OneBot 11 → raw action）。 */
export async function fetchGroupMembers(session: any, groupId: string | number): Promise<{ ok: boolean; members: GroupMemberHit[]; error?: string }> {
  const bot = session?.bot;
  const internal = bot?.internal;
  const gidStr = String(groupId);
  const gidNum = Number(groupId);

  const getters: Array<{ name: string; available: () => boolean; run: () => Promise<any> }> = [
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
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => callOneBotRaw(internal, 'get_group_member_list', { group_id: gidNum }),
    },
  ];

  let saw1404 = false;
  let lastError = '';
  for (const getter of getters) {
    if (!getter.available()) continue;
    try {
      const res = await getter.run();
      const rawList = Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : []);
      const members = rawList.map(normalizeMember).filter((m: GroupMemberHit | null): m is GroupMemberHit => Boolean(m));
      if (members.length) return { ok: true, members };
    } catch (error: any) {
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
export function filterGroupMembers(members: GroupMemberHit[], keyword: string, limit = 8): GroupMemberHit[] {
  const q = String(keyword || '').trim().toLowerCase();
  if (!q) return members.slice(0, limit);
  const scored = members
    .map((m) => {
      const card = m.card.toLowerCase();
      const nick = m.nickname.toLowerCase();
      const uid = m.userId.toLowerCase();
      let score = 0;
      if (uid === q || card === q || nick === q) score = 100;
      else if (card.startsWith(q) || nick.startsWith(q)) score = 70;
      else if (card.includes(q) || nick.includes(q) || uid.includes(q)) score = 40;
      return { m, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((item) => item.m);
}

/** 仅供测试重置缓存 */
export function resetGuildActionCache(): void {
  preferredChannel.clear();
}

/** 常用中文/英文表情名 → QQ 系统表情 ID 映射表（也支持直接传数字 ID） */
export const EMOJI_NAME_TO_ID: Record<string, string> = {
  // 点赞/认可
  '赞': '76', '点赞': '76', '强': '76', '大拇指': '76', 'thumbsup': '76', 'like': '76', '+1': '76',
  '踩': '77', '弱': '77', 'thumbsdown': '77',
  'ok': '124', 'OK': '124', '好的': '124',
  '鼓掌': '99', '拍手': '99', 'clap': '99',
  '握手': '78', '抱拳': '118', '敬礼': '339', '666': '298', '牛': '299',
  // 喜欢/情绪
  '爱心': '66', '心': '66', '比心': '66', 'heart': '66', 'love': '66',
  '玫瑰': '63', '花': '63', 'rose': '63',
  '贴贴': '49', '抱抱': '49', '拥抱': '49',
  '星星眼': '297', '崇拜': '297', '色': '2',
  // 笑/玩梗
  '大笑': '4', '哈哈': '4', '笑': '14', '微笑': '14', '开心': '21', 'laugh': '4',
  '偷笑': '20', '坏笑': '106', '奸笑': '106',
  '笑哭': '264', '捂脸': '264', '破涕为笑': '264', 'lol': '264',
  '狗头': '277', 'doge': '277',
  '滑稽': '178', '吃瓜': '271', '摸鱼': '285', '躺平': '319',
  // 惊讶/无语/委屈/哭
  '震惊': '0', '惊讶': '0', 'wow': '0',
  '疑问': '32', '问号': '32', '?': '32', '？': '32',
  '流泪': '9', '大哭': '9', '哭': '5', '泪': '9', 'cry': '9',
  '委屈': '49', '可怜': '111',
  '汗': '27', '流汗': '27', '擦汗': '97', '尴尬': '10',
  '晕': '34', '敲打': '38', '抠鼻': '98',
  '生气': '11', '怒': '11', '发怒': '11', 'angry': '11',
  // 物品/庆祝
  '火': '187', '火焰': '187', 'fire': '187',
  '庆祝': '144', '烟花': '144', '礼花': '144',
  '咖啡': '60', '啤酒': '101', '干杯': '101', '棒棒糖': '147', '菜刀': '112',
};

/** 将表情名或数字 ID 解析为 QQ 系统表情 ID；无法识别时返回 null */
export function resolveEmojiId(input: string | number): string | null {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  if (/^\d{1,5}$/.test(raw)) return raw;
  const exact = EMOJI_NAME_TO_ID[raw] || EMOJI_NAME_TO_ID[raw.toLowerCase()];
  if (exact) return exact;
  // 模糊包含匹配仅针对 >=2 字的词（例如「点个点赞」「竖大拇指」「贴个狗头」），避免单字误命中无关词
  const lower = raw.toLowerCase();
  for (const [k, id] of Object.entries(EMOJI_NAME_TO_ID)) {
    if (k.length >= 2 && lower.includes(k.toLowerCase())) return id;
  }
  return null;
}

/** 通用只读查询降级链 */
async function runQueryFallback<T = any>(
  session: any,
  action: string,
  candidates: Array<{ name: string; available: () => boolean; run: () => Promise<any> }>,
): Promise<{ ok: boolean; via?: string; data?: T; unsupported1404?: boolean; error?: string }> {
  const key = botKey(session, `query:${action}`);
  const cached = preferredChannel.get(key);
  const ordered = cached
    ? [...candidates.filter((c) => c.name === cached), ...candidates.filter((c) => c.name !== cached)]
    : candidates;

  let saw1404 = false;
  let lastError = '';
  let tried = 0;

  for (const cand of ordered) {
    if (!cand.available()) continue;
    tried += 1;
    try {
      const raw = await cand.run();
      preferredChannel.set(key, cand.name);
      const data = (raw && typeof raw === 'object' && 'data' in raw && raw.data !== undefined)
        ? raw.data
        : raw;
      return { ok: true, via: cand.name, data: data as T };
    } catch (error: any) {
      if (isApiNotFound1404(error)) {
        saw1404 = true;
        if (preferredChannel.get(key) === cand.name) preferredChannel.delete(key);
        lastError = String(error?.message || error || '1404');
        continue;
      }
      return { ok: false, via: cand.name, error: String(error?.message || error || 'unknown') };
    }
  }

  if (saw1404 || tried === 0) {
    return {
      ok: false,
      unsupported1404: true,
      error: tried === 0
        ? '当前适配器未暴露该查询接口。'
        : '当前协议端不支持该查询接口（1404），请检查协议端是否开放对应 API。',
    };
  }
  return { ok: false, error: lastError || '查询失败' };
}

/** 通用贴表情（消息回应）。 */
export async function execMessageReaction(
  session: any,
  groupId: string | number,
  messageId: string,
  emojiInput: string | number,
  set = true,
): Promise<GuildActionResult & { emojiId?: string }> {
  const emojiId = resolveEmojiId(emojiInput);
  if (!emojiId) {
    return { ok: false, error: `未能识别表情「${emojiInput}」，请传入常见表情名（如 赞/爱心/笑哭/狗头/吃瓜）或数字表情 ID。` };
  }
  const bot = session?.bot;
  const internal = bot?.internal;
  const mid = String(messageId || '').trim();
  const gidNum = Number(groupId);
  const ch = String(session?.channelId || groupId || '');
  if (!mid) return { ok: false, error: '缺少目标 message_id' };

  const midParam = /^\d+$/.test(mid) ? Number(mid) : mid;
  const res = await runFallbackChain(session, set ? 'react:add' : 'react:del', [
    {
      name: 'onebot:raw:set_msg_emoji_like',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'set_msg_emoji_like', {
          message_id: midParam,
          emoji_id: emojiId,
          set: Boolean(set),
        });
      },
    },
    {
      name: 'onebot:raw:set_group_reaction',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => {
        await callOneBotRaw(internal, 'set_group_reaction', {
          group_id: gidNum,
          message_id: midParam,
          code: emojiId,
          is_set: Boolean(set),
        });
      },
    },
    {
      name: 'satori:reaction',
      available: () => Boolean(ch) && typeof (set ? bot?.createReaction : bot?.deleteReaction) === 'function',
      run: async () => {
        if (set) await bot.createReaction(ch, mid, emojiId);
        else await bot.deleteReaction(ch, mid, emojiId);
      },
    },
  ]);
  return { ...res, emojiId };
}

/** 通用群内戳一戳。 */
export async function execGroupPoke(
  session: any,
  groupId: string | number,
  userId: string | number,
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  const uidNum = Number(userId);
  if (!Number.isFinite(gidNum) || !Number.isFinite(uidNum)) {
    return { ok: false, error: '缺少有效的 group_id 或 user_id' };
  }

  return runFallbackChain(session, 'poke', [
    {
      name: 'onebot:raw:group_poke',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'group_poke', { group_id: gidNum, user_id: uidNum });
      },
    },
    {
      name: 'onebot:raw:send_poke',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'send_poke', { group_id: gidNum, user_id: uidNum });
      },
    },
    {
      name: 'onebot:sendGroupPoke',
      available: () => typeof internal?.sendGroupPoke === 'function',
      run: async () => {
        await internal.sendGroupPoke(gidNum, uidNum);
      },
    },
  ]);
}

/** 通用资料卡点赞（times 限制 1~10）。 */
export async function execSendLike(
  session: any,
  userId: string | number,
  times = 1,
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const uidNum = Number(userId);
  const count = Math.max(1, Math.min(10, Math.floor(Number(times) || 1)));
  if (!Number.isFinite(uidNum)) {
    return { ok: false, error: '缺少有效的 user_id' };
  }

  return runFallbackChain(session, 'send_like', [
    {
      name: 'onebot:sendLike',
      available: () => typeof internal?.sendLike === 'function',
      run: async () => {
        await internal.sendLike(uidNum, count);
      },
    },
    {
      name: 'onebot:raw:send_like',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'send_like', { user_id: uidNum, times: count });
      },
    },
  ]);
}

/** 通用发群公告。 */
export async function execSendGroupNotice(
  session: any,
  groupId: string | number,
  content: string,
  image = '',
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  const text = String(content || '').trim();
  if (!Number.isFinite(gidNum) || !text) {
    return { ok: false, error: '群号或公告内容不能为空' };
  }
  const payload: Record<string, any> = { group_id: gidNum, content: text };
  if (image && String(image).trim()) payload.image = String(image).trim();

  return runFallbackChain(session, 'send_group_notice', [
    {
      name: 'onebot:raw:_send_group_notice',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, '_send_group_notice', payload);
      },
    },
    {
      name: 'onebot:raw:send_group_notice',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'send_group_notice', payload);
      },
    },
  ]);
}

/** 通用全体禁言 / 解除全体禁言。 */
export async function execGroupWholeBan(
  session: any,
  groupId: string | number,
  enable: boolean,
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  if (!Number.isFinite(gidNum)) return { ok: false, error: '无效群号' };

  return runFallbackChain(session, 'whole_ban', [
    {
      name: 'onebot:setGroupWholeBan',
      available: () => typeof internal?.setGroupWholeBan === 'function',
      run: async () => {
        await internal.setGroupWholeBan(gidNum, Boolean(enable));
      },
    },
    {
      name: 'onebot:raw:set_group_whole_ban',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'set_group_whole_ban', { group_id: gidNum, enable: Boolean(enable) });
      },
    },
  ]);
}

/** 通用设/删群精华消息。 */
export async function execEssenceMessage(
  session: any,
  messageId: string,
  add = true,
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const mid = String(messageId || '').trim();
  if (!mid) return { ok: false, error: '缺少 message_id' };
  const actionName = add ? 'set_essence_msg' : 'delete_essence_msg';
  const methodName = add ? 'setEssenceMsg' : 'deleteEssenceMsg';

  return runFallbackChain(session, actionName, [
    {
      name: `onebot:${methodName}`,
      available: () => typeof internal?.[methodName] === 'function',
      run: async () => {
        await internal[methodName](mid);
      },
    },
    {
      name: `onebot:raw:${actionName}`,
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, actionName, { message_id: /^\d+$/.test(mid) ? Number(mid) : mid });
      },
    },
  ]);
}

/** 通用修改群名片（card 为空串表示清空群名片）。 */
export async function execSetGroupCard(
  session: any,
  groupId: string | number,
  userId: string | number,
  card: string,
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  const uidNum = Number(userId);
  const nextCard = String(card ?? '').trim().slice(0, 60);
  if (!Number.isFinite(gidNum) || !Number.isFinite(uidNum)) {
    return { ok: false, error: '缺少有效的 group_id 或 user_id' };
  }

  return runFallbackChain(session, 'set_group_card', [
    {
      name: 'onebot:setGroupCard',
      available: () => typeof internal?.setGroupCard === 'function',
      run: async () => {
        await internal.setGroupCard(gidNum, uidNum, nextCard);
      },
    },
    {
      name: 'onebot:raw:set_group_card',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'set_group_card', { group_id: gidNum, user_id: uidNum, card: nextCard });
      },
    },
  ]);
}

/** 通用修改群名称。 */
export async function execSetGroupName(
  session: any,
  groupId: string | number,
  groupName: string,
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  const name = String(groupName || '').trim().slice(0, 60);
  if (!Number.isFinite(gidNum) || !name) {
    return { ok: false, error: '群号或新群名不能为空' };
  }

  return runFallbackChain(session, 'set_group_name', [
    {
      name: 'onebot:setGroupName',
      available: () => typeof internal?.setGroupName === 'function',
      run: async () => {
        await internal.setGroupName(gidNum, name);
      },
    },
    {
      name: 'onebot:raw:set_group_name',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'set_group_name', { group_id: gidNum, group_name: name });
      },
    },
  ]);
}

/** 通用设置群成员专属头衔（通常需要机器人为群主）。 */
export async function execSetGroupSpecialTitle(
  session: any,
  groupId: string | number,
  userId: string | number,
  specialTitle: string,
  duration = -1,
): Promise<GuildActionResult> {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  const uidNum = Number(userId);
  const title = String(specialTitle ?? '').trim().slice(0, 30);
  if (!Number.isFinite(gidNum) || !Number.isFinite(uidNum)) {
    return { ok: false, error: '缺少有效的 group_id 或 user_id' };
  }

  return runFallbackChain(session, 'set_group_special_title', [
    {
      name: 'onebot:setGroupSpecialTitle',
      available: () => typeof internal?.setGroupSpecialTitle === 'function',
      run: async () => {
        await internal.setGroupSpecialTitle(gidNum, uidNum, title, duration);
      },
    },
    {
      name: 'onebot:raw:set_group_special_title',
      available: () => hasOneBotRaw(internal),
      run: async () => {
        await callOneBotRaw(internal, 'set_group_special_title', {
          group_id: gidNum,
          user_id: uidNum,
          special_title: title,
          duration,
        });
      },
    },
  ]);
}

/** 查询群基本信息。 */
export async function fetchGroupInfo(session: any, groupId: string | number) {
  const bot = session?.bot;
  const internal = bot?.internal;
  const gidStr = String(groupId);
  const gidNum = Number(groupId);
  return runQueryFallback(session, 'group_info', [
    {
      name: 'onebot:getGroupInfo',
      available: () => typeof internal?.getGroupInfo === 'function' && Number.isFinite(gidNum),
      run: async () => internal.getGroupInfo(gidNum, false),
    },
    {
      name: 'onebot:raw:get_group_info',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => callOneBotRaw(internal, 'get_group_info', { group_id: gidNum, no_cache: false }),
    },
    {
      name: 'satori:getGuild',
      available: () => typeof bot?.getGuild === 'function',
      run: async () => bot.getGuild(gidStr),
    },
  ]);
}

/** 查询群公告列表。 */
export async function fetchGroupNotices(session: any, groupId: string | number) {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  return runQueryFallback(session, 'group_notices', [
    {
      name: 'onebot:raw:_get_group_notice',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => callOneBotRaw(internal, '_get_group_notice', { group_id: gidNum }),
    },
    {
      name: 'onebot:raw:get_group_notice',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => callOneBotRaw(internal, 'get_group_notice', { group_id: gidNum }),
    },
  ]);
}

/** 查询群精华消息列表。 */
export async function fetchEssenceMessages(session: any, groupId: string | number) {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  return runQueryFallback(session, 'essence_list', [
    {
      name: 'onebot:getEssenceMsgList',
      available: () => typeof internal?.getEssenceMsgList === 'function' && Number.isFinite(gidNum),
      run: async () => internal.getEssenceMsgList(gidNum),
    },
    {
      name: 'onebot:raw:get_essence_msg_list',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => callOneBotRaw(internal, 'get_essence_msg_list', { group_id: gidNum }),
    },
  ]);
}

/** 查询当前群内被禁言成员列表。 */
export async function fetchGroupShutList(session: any, groupId: string | number) {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  return runQueryFallback(session, 'shut_list', [
    {
      name: 'onebot:raw:get_group_shut_list',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => callOneBotRaw(internal, 'get_group_shut_list', { group_id: gidNum }),
    },
  ]);
}

/** 查询群荣誉信息（龙王/群聊之火/快乐源泉等）。 */
export async function fetchGroupHonorInfo(session: any, groupId: string | number, type = 'all') {
  const internal = session?.bot?.internal;
  const gidNum = Number(groupId);
  return runQueryFallback(session, 'group_honor', [
    {
      name: 'onebot:getGroupHonorInfo',
      available: () => typeof internal?.getGroupHonorInfo === 'function' && Number.isFinite(gidNum),
      run: async () => internal.getGroupHonorInfo(gidNum, type),
    },
    {
      name: 'onebot:raw:get_group_honor_info',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum),
      run: async () => callOneBotRaw(internal, 'get_group_honor_info', { group_id: gidNum, type }),
    },
  ]);
}

/** 查询指定群成员详情。 */
export async function fetchGroupMemberInfo(session: any, groupId: string | number, userId: string | number) {
  const bot = session?.bot;
  const internal = bot?.internal;
  const gidStr = String(groupId);
  const uidStr = String(userId);
  const gidNum = Number(groupId);
  const uidNum = Number(userId);
  return runQueryFallback(session, 'member_info', [
    {
      name: 'onebot:getGroupMemberInfo',
      available: () => typeof internal?.getGroupMemberInfo === 'function' && Number.isFinite(gidNum) && Number.isFinite(uidNum),
      run: async () => internal.getGroupMemberInfo(gidNum, uidNum, false),
    },
    {
      name: 'onebot:raw:get_group_member_info',
      available: () => hasOneBotRaw(internal) && Number.isFinite(gidNum) && Number.isFinite(uidNum),
      run: async () => callOneBotRaw(internal, 'get_group_member_info', { group_id: gidNum, user_id: uidNum, no_cache: false }),
    },
    {
      name: 'satori:getGuildMember',
      available: () => typeof bot?.getGuildMember === 'function',
      run: async () => bot.getGuildMember(gidStr, uidStr),
    },
  ]);
}
