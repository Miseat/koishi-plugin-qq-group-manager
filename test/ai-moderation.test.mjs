import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  KickApprovalStore,
  parseApprovalCommand,
  parseApprovalReplyText,
} = require('../lib/ai/moderation/approval.js');
const {
  shouldScreenWithAi,
  evaluateModerationWithAi,
} = require('../lib/ai/moderation/engine.js');

test('ai-moderation: shouldScreenWithAi 仅过滤空消息与极短语气词，其余一律交大模型语义审查', () => {
  assert.equal(shouldScreenWithAi({ text: '', mode: 'all' }).screen, false);
  assert.equal(shouldScreenWithAi({ text: '哈哈', mode: 'hybrid' }).screen, false);
  assert.equal(shouldScreenWithAi({ text: 'ok', mode: 'all' }).screen, false);
  assert.equal(shouldScreenWithAi({ text: '加我一起赚外快', mode: 'hybrid' }).screen, true);
  assert.equal(shouldScreenWithAi({ text: '加我一起赚外快', mode: 'hybrid' }).reason, 'semantic-review');
  assert.equal(shouldScreenWithAi({ text: '新群开了来领资料', mode: 'all' }).screen, true);
  assert.equal(shouldScreenWithAi({ text: '普通句子', mode: 'hybrid', whitelistBypassed: true }).reason, 'whitelist-bypassed');
  assert.equal(shouldScreenWithAi({ text: '低分疑似', mode: 'hybrid', hasRulePartialHit: true }).reason, 'rule-partial-hit');
  assert.equal(shouldScreenWithAi({ text: 'https://example.com', mode: 'hybrid', hasLinkOrCard: true }).reason, 'link-or-card');
});

test('ai-moderation: evaluateModerationWithAi 禁言时长硬上限裁剪与提议踢人', async () => {
  const muteCaller = async () => ({
    ok: true,
    text: '',
    toolCalls: [
      { id: 't1', name: 'delete_message', arguments: JSON.stringify({ reason: '谐音广告' }) },
      { id: 't2', name: 'mute_member', arguments: JSON.stringify({ minutes: 9999, reason: '谐音广告引流' }) },
    ],
  });

  const res = await evaluateModerationWithAi(muteCaller, {
    groupId: '10001',
    userId: '20002',
    userName: '小明',
    messageId: 'm1',
    text: '加我绿泡泡日结',
    bannedWords: ['加微信', '日结'],
    strongKeywords: [],
    whitelistKeywords: ['宣传部'],
    recentContext: [],
    recentViolationCount: 1,
    maxMuteMinutes: 30,
    allowDelete: true,
    allowKickPropose: true,
    dryRun: false,
  });

  assert.equal(res.ok, true);
  assert.equal(res.handled, true);
  assert.equal(res.action, 'mute');
  assert.equal(res.deleteMessage, true);
  assert.equal(res.muteMinutes, 30);

  const kickCaller = async () => ({
    ok: true,
    text: '',
    toolCalls: [
      { id: 't3', name: 'propose_kick', arguments: JSON.stringify({ reason: '多次恶意刷屏广告', severity: 'high' }) },
    ],
  });
  const kickRes = await evaluateModerationWithAi(kickCaller, {
    groupId: '10001',
    userId: '20002',
    userName: '广告号',
    messageId: 'm2',
    text: '专业刷单扫码',
    bannedWords: ['刷单'],
    strongKeywords: [],
    whitelistKeywords: [],
    recentContext: [],
    recentViolationCount: 4,
    maxMuteMinutes: 60,
    allowDelete: true,
    allowKickPropose: true,
    dryRun: false,
  });
  assert.equal(kickRes.ok, true);
  assert.equal(kickRes.action, 'propose_kick');
});

test('KickApprovalStore: 命令解析、引用审批、审批通过与过期失效', () => {
  assert.deepEqual(parseApprovalCommand('[approve] #K101'), { decision: 'approve', code: 'K101' });
  assert.deepEqual(parseApprovalCommand('[reject] K102'), { decision: 'reject', code: 'K102' });
  assert.equal(parseApprovalReplyText('同意！'), 'approve');
  assert.equal(parseApprovalReplyText('拒绝'), 'reject');
  assert.equal(parseApprovalReplyText('随便聊聊'), null);

  let fakeNow = 1_000_000;
  const store = new KickApprovalStore(() => fakeNow);
  const t1 = store.create({
    actionId: 'a1',
    groupId: 'g1',
    targetUserId: 'u1',
    targetName: '广告号',
    messageId: 'm1',
    snippet: '刷单加v',
    reason: '恶意广告',
    ttlMinutes: 10,
  });
  store.bindNoticeMessage(t1.id, 'notice-1');
  assert.equal(store.findPendingByNotice('g1', 'notice-1')?.id, t1.id);

  const approved = store.resolve('g1', t1.id, 'approve', 'admin-1');
  assert.equal(approved.ok, true);
  assert.equal(approved.ticket.status, 'approved');
  assert.equal(approved.ticket.approverId, 'admin-1');

  const t2 = store.create({
    actionId: 'a2',
    groupId: 'g1',
    targetUserId: 'u2',
    targetName: '用户2',
    messageId: 'm2',
    snippet: 'test',
    reason: 'test',
    ttlMinutes: 5,
  });
  fakeNow += 6 * 60_000;
  const expired = store.pruneExpired();
  assert.equal(expired.length, 1);
  assert.equal(expired[0].id, t2.id);
  assert.equal(expired[0].status, 'expired');
});
