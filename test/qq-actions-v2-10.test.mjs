import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  resolveEmojiId,
  execMessageReaction,
  execGroupPoke,
  execSendLike,
  execSendGroupNotice,
  execGroupWholeBan,
  execEssenceMessage,
  execSetGroupCard,
  execSetGroupName,
  execSetGroupSpecialTitle,
  fetchGroupInfo,
  fetchGroupNotices,
  fetchEssenceMessages,
  fetchGroupShutList,
  fetchGroupHonorInfo,
  fetchGroupMemberInfo,
  resetGuildActionCache,
} = require('../lib/core/guild-actions.js');
const {
  parseAtSegments,
  createFunCooldownState,
  createQqReadTools,
  createQqFunTools,
  createQqAdminExtraTools,
} = require('../lib/ai/tools/qq-actions.js');
const { detectUnverifiedActionClaim } = require('../lib/ai/agent/action-guard.js');
const { QQGroupManagerService } = require('../lib/service.js');

function createMockSession(rawCalls = [], overrides = {}) {
  const sent = [];
  const session = {
    platform: 'onebot',
    guildId: '765830007',
    channelId: '765830007',
    userId: '10001',
    messageId: 'msg-100',
    content: '',
    elements: [],
    quote: { id: 'msg-099', content: '被引用的消息' },
    bot: {
      selfId: '3080427057',
      internal: {
        async _request(action, params) {
          rawCalls.push({ action, params });
          if (action === 'get_group_member_list') {
            return { data: [{ user_id: 20002, nickname: '小明', card: '群友小明', role: 'member' }] };
          }
          if (action === 'get_group_info') {
            return { data: { group_id: 765830007, group_name: '测试群', member_count: 42, max_member_count: 500 } };
          }
          if (action === '_get_group_notice') {
            return { data: [{ notice_id: 'n1', sender_id: 10001, message: { text: '今晚8点开黑' } }] };
          }
          if (action === 'get_essence_msg_list') {
            return { data: [{ message_id: 'm1', sender_nick: '小明', sender_id: 20002, content: [{ type: 'text', data: { text: '神回复' } }] }] };
          }
          if (action === 'get_group_shut_list') {
            return { data: [{ uin: 30003, cardName: '话痨', shutUpTime: 1800000000 }] };
          }
          if (action === 'get_group_honor_info') {
            return { data: { current_talkative: { user_id: 20002, nickname: '小明', day_count: 3 } } };
          }
          if (action === 'get_group_member_info') {
            return { data: { user_id: 20002, nickname: '小明', card: '群友小明', role: 'member', level: '10' } };
          }
          return { status: 'ok', retcode: 0 };
        },
      },
    },
    async send(msg) {
      sent.push(msg);
      return ['sent-1'];
    },
    ...overrides,
  };
  return { session, sent };
}

test('resolveEmojiId: 支持常见中文/英文表情名与数字 ID', () => {
  assert.equal(resolveEmojiId('赞'), '76');
  assert.equal(resolveEmojiId('爱心'), '66');
  assert.equal(resolveEmojiId('狗头'), '277');
  assert.equal(resolveEmojiId('贴个吃瓜'), '271');
  assert.equal(resolveEmojiId('264'), '264');
  assert.equal(resolveEmojiId('不存在的火星表情'), null);
});

test('parseAtSegments: 正确拆分 <at qq> 与 <at all>，非管理员自动剥离 @all', () => {
  const segsUser = parseAtSegments('找一下 <at qq="20002"/> 和 <at all/> 集合', { allowAtAll: false });
  assert.deepEqual(segsUser, [
    { type: 'text', text: '找一下 ' },
    { type: 'at', id: '20002' },
    { type: 'text', text: ' 和  集合' },
  ]);

  const segsAdmin = parseAtSegments('<at all/> 大家看公告 <at id="20002"/>', { allowAtAll: true });
  assert.deepEqual(segsAdmin, [
    { type: 'at', id: 'all' },
    { type: 'text', text: ' 大家看公告 ' },
    { type: 'at', id: '20002' },
  ]);
});

test('guild-actions: 贴表情/戳一戳/点赞/发公告/全体禁言/精华/名片/群名/头衔与只读查询走通 OneBot raw', async () => {
  resetGuildActionCache();
  const calls = [];
  const { session } = createMockSession(calls);

  const rReact = await execMessageReaction(session, '765830007', 'msg-099', '赞', true);
  assert.equal(rReact.ok, true);
  assert.equal(rReact.emojiId, '76');

  const rPoke = await execGroupPoke(session, '765830007', '20002');
  assert.equal(rPoke.ok, true);

  const rLike = await execSendLike(session, '20002', 3);
  assert.equal(rLike.ok, true);

  const rNotice = await execSendGroupNotice(session, '765830007', '今晚开黑');
  assert.equal(rNotice.ok, true);

  const rWhole = await execGroupWholeBan(session, '765830007', true);
  assert.equal(rWhole.ok, true);

  const rEss = await execEssenceMessage(session, 'msg-099', true);
  assert.equal(rEss.ok, true);

  const rCard = await execSetGroupCard(session, '765830007', '20002', '新名片');
  assert.equal(rCard.ok, true);

  const rName = await execSetGroupName(session, '765830007', '新群名');
  assert.equal(rName.ok, true);

  const rTitle = await execSetGroupSpecialTitle(session, '765830007', '20002', '群宠');
  assert.equal(rTitle.ok, true);

  const qInfo = await fetchGroupInfo(session, '765830007');
  assert.equal(qInfo.ok, true);
  assert.equal(qInfo.data.group_name, '测试群');

  const qNotices = await fetchGroupNotices(session, '765830007');
  assert.equal(qNotices.ok, true);
  assert.equal(qNotices.data.length, 1);

  const qEss = await fetchEssenceMessages(session, '765830007');
  assert.equal(qEss.ok, true);

  const qShut = await fetchGroupShutList(session, '765830007');
  assert.equal(qShut.ok, true);

  const qHonor = await fetchGroupHonorInfo(session, '765830007');
  assert.equal(qHonor.ok, true);

  const qMem = await fetchGroupMemberInfo(session, '765830007', '20002');
  assert.equal(qMem.ok, true);

  const actions = calls.map((c) => c.action);
  assert.ok(actions.includes('set_msg_emoji_like'));
  assert.ok(actions.includes('group_poke'));
  assert.ok(actions.includes('send_like'));
  assert.ok(actions.includes('_send_group_notice'));
  assert.ok(actions.includes('set_group_whole_ban'));
  assert.ok(actions.includes('set_essence_msg'));
  assert.ok(actions.includes('set_group_card'));
  assert.ok(actions.includes('set_group_name'));
  assert.ok(actions.includes('set_group_special_title'));
});

test('qq-actions 工具集: 娱乐开关关闭时不挂载娱乐工具，开启时支持冷却与聚合查询/管理', async () => {
  resetGuildActionCache();
  const calls = [];
  const { session } = createMockSession(calls);

  const funOff = createQqFunTools({ session, groupId: '765830007', enableFunInteraction: false });
  assert.equal(funOff.length, 0);

  const cooldown = createFunCooldownState();
  const funOn = createQqFunTools({
    session,
    groupId: '765830007',
    enableFunInteraction: true,
    funCooldownMs: 15000,
    cooldown,
    defaultMessageId: 'msg-099',
  });
  assert.deepEqual(funOn.map((t) => t.name), ['react_message', 'poke_member', 'send_like']);

  const pokeTool = funOn.find((t) => t.name === 'poke_member');
  const first = JSON.parse(await pokeTool.execute({ target_qq: '20002' }, {}));
  assert.equal(first.ok, true);
  const second = JSON.parse(await pokeTool.execute({ target_qq: '20002' }, {}));
  assert.equal(second.ok, false);
  assert.match(second.error, /冷却中/);

  const readTools = createQqReadTools({ session, groupId: '765830007' });
  const queryTool = readTools.find((t) => t.name === 'query_group_info');
  const qRes = JSON.parse(await queryTool.execute({ type: 'notices' }, {}));
  assert.equal(qRes.ok, true);
  assert.equal(qRes.notices[0].text, '今晚8点开黑');

  const adminExtra = createQqAdminExtraTools({ session, groupId: '765830007', isAdmin: true, dryRun: false });
  assert.deepEqual(adminExtra.map((t) => t.name), ['send_group_notice', 'manage_group_extra']);
  const noticeRes = JSON.parse(await adminExtra[0].execute({ content: '测试公告' }, {}));
  assert.equal(noticeRes.ok, true);
});

test('action-guard: 拦截嘴上声称发公告、全体禁言或贴表情但未调工具', () => {
  assert.equal(detectUnverifiedActionClaim('群公告已经发布好了！', []).actionKind, 'notice');
  assert.equal(detectUnverifiedActionClaim('群公告已经发布好了！', [{ name: 'send_group_notice', ok: true }]).claimed, false);
  assert.equal(detectUnverifiedActionClaim('已经开启了全体禁言。', []).actionKind, 'extra_admin');
  assert.equal(detectUnverifiedActionClaim('已经贴好表情啦！', []).actionKind, 'fun');
  assert.equal(detectUnverifiedActionClaim('抱歉发不了群公告，协议端未开权限。', []).claimed, false);
});

test('service: sendReply 正确渲染 <at>，菜单包含新指令，娱乐开关关闭时拦截 [poke]', async () => {
  resetGuildActionCache();
  const calls = [];
  const { session, sent } = createMockSession(calls);
  const svc = Object.create(QQGroupManagerService.prototype);
  svc.config = {
    enableFunInteractionTools: true,
    funInteractionCooldownSeconds: 0,
    aiQuoteReplyMode: 'never',
    allowedUserIds: ['10001'],
  };
  svc._logger = { info() {}, warn() {}, error() {} };
  svc.styleText = (s) => s;
  svc.cmdPrefix = (_k, d) => d;
  svc.extractMentionedTargets = () => [];
  svc.shouldExemptViolationPunish = async () => true;
  svc.sessionTag = () => 'test';

  await svc.sendReply(session, '你好 <at qq="20002"/> 欢迎！', { allowAtAll: false });
  assert.equal(sent.length, 1);
  assert.ok(Array.isArray(sent[0]));
  assert.equal(sent[0][1].type, 'at');
  assert.equal(sent[0][1].attrs.id, '20002');

  sent.length = 0;
  await svc.sendCommandMenu(session);
  const menuText = String(sent[0]);
  assert.match(menuText, /\[notice\]/);
  assert.match(menuText, /\[groupinfo\]/);
  assert.match(menuText, /\[react\]/);
  assert.match(menuText, /\[poke\]/);

  // 娱乐开关关闭后，[poke] 被拦截
  sent.length = 0;
  svc.config.enableFunInteractionTools = false;
  await svc.routeBracketCommand({ ...session, content: '[poke] 20002' });
  assert.match(String(sent[0]), /未开启群娱乐互动/);
});

test('v2.0.0-11: callOneBotRaw 校验 retcode !== 0 不吞错并触发降级，protectAtTags 免疫 <[^>]+> 与 Markdown 过滤', async () => {
  resetGuildActionCache();
  const { callOneBotRaw } = require('../lib/core/guild-actions.js');
  const { protectAtTags, restoreAtTags, createSendMessageTool } = require('../lib/ai/tools/qq-actions.js');

  // 1) _request 返回 retcode=1400 时必须抛错，绝不静默成功
  await assert.rejects(
    () => callOneBotRaw({
      async _request() { return { status: 'failed', retcode: 1400, wording: 'BAD_EMOJI' }; },
    }, 'set_msg_emoji_like', { message_id: 1, emoji_id: '99999' }),
    /retcode=1400.*BAD_EMOJI/,
  );

  // 2) set_msg_emoji_like 报 1404 时应自动降级到 set_group_reaction 且传 is_set
  const tried = [];
  const res = await execMessageReaction({
    platform: 'onebot',
    bot: {
      selfId: '3080427057',
      internal: {
        async _request(action, params) {
          tried.push({ action, params });
          if (action === 'set_msg_emoji_like') {
            return { status: 'failed', retcode: 1404, wording: 'NERONET_ACTION_NOT_SUPPORTED' };
          }
          return { status: 'ok', retcode: 0, data: null };
        },
      },
    },
  }, '765830007', '987363966', '狗头', true);
  assert.equal(res.ok, true);
  assert.equal(res.via, 'onebot:raw:set_group_reaction');
  assert.equal(tried[1].params.is_set, true);
  assert.equal(tried[1].params.message_id, 987363966);

  // 3) protectAtTags / restoreAtTags 穿过模拟 qqgm-chat-style 过滤器不被删除
  const { masked, tokens } = protectAtTags('喏，真艾特了：<at qq="3310359184"/> 骂你呢');
  const afterStyleFilter = masked.replace(/[*_~`]/g, '').replace(/<[^>]+>/g, '');
  const restored = restoreAtTags(afterStyleFilter, tokens);
  assert.equal(restored, '喏，真艾特了：<at qq="3310359184"/> 骂你呢');

  // 4) send_message 工具：结构化 at_qqs、普通成员拦截 all、单轮最多 3 次
  const delivered = [];
  const handle = createSendMessageTool({
    allowAtAll: false,
    maxCalls: 2,
    pauseMs: 0,
    async deliver(payload) {
      delivered.push(payload);
      return { ok: true, sentText: payload.text };
    },
  });
  const r1 = JSON.parse(await handle.tool.execute({ text: '第一句', at_qqs: ['3310359184', 'all'] }, {}));
  assert.equal(r1.ok, true);
  assert.equal(delivered[0].text, '<at qq="3310359184"/> 第一句');
  const r2 = JSON.parse(await handle.tool.execute({ text: '换个角度补充一句', reply_to_message_id: '987363966' }, {}));
  assert.equal(r2.ok, true);
  assert.equal(delivered[1].quoteId, '987363966');
  const r3 = JSON.parse(await handle.tool.execute({ text: '第三句应被拦截' }, {}));
  assert.equal(r3.ok, false);
  assert.match(r3.error, /上限/);
});
