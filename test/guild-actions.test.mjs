import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  execGuildMute,
  execGuildKick,
  execDeleteMessage,
  fetchGroupMembers,
  filterGroupMembers,
  resetGuildActionCache,
} = require('../lib/core/guild-actions.js');

test('guild-actions: Satori 报 1404 时自动切换到 OneBot 11 并缓存命中通道', async () => {
  resetGuildActionCache();
  const calls = [];
  const session = {
    platform: 'onebot',
    bot: {
      selfId: '3080427057',
      async muteGuildMember() {
        calls.push('satori');
        const err = new Error('retcode 1404 API not found');
        err.retcode = 1404;
        throw err;
      },
      internal: {
        async setGroupBan(gid, uid, sec) {
          calls.push(`onebot:${gid}:${uid}:${sec}`);
        },
      },
    },
  };

  const r1 = await execGuildMute(session, '10001', '20002', 600);
  assert.equal(r1.ok, true);
  assert.equal(r1.via, 'onebot:setGroupBan');
  assert.deepEqual(calls, ['satori', 'onebot:10001:20002:600']);

  // 第二次应直接命中缓存通道，不再试 satori
  calls.length = 0;
  const r2 = await execGuildMute(session, '10001', '20002', 300);
  assert.equal(r2.ok, true);
  assert.deepEqual(calls, ['onebot:10001:20002:300']);
});

test('guild-actions: 全部通道均返回 1404 时给出明确提示', async () => {
  resetGuildActionCache();
  const err1404 = Object.assign(new Error('1404 unsupported action'), { retcode: 1404 });
  const session = {
    platform: 'onebot',
    bot: {
      selfId: '999999',
      async muteGuildMember() { throw err1404; },
      internal: {
        async setGroupBan() { throw err1404; },
        async _request() { throw err1404; },
      },
    },
  };

  const r = await execGuildMute(session, '10001', '20002', 600);
  assert.equal(r.ok, false);
  assert.equal(r.unsupported1404, true);
  assert.match(r.error, /1404/);
});

test('guild-actions: 踢人与撤回自动回退 raw action', async () => {
  resetGuildActionCache();
  const rawCalls = [];
  const session = {
    platform: 'onebot',
    bot: {
      selfId: '888888',
      internal: {
        async _request(action, params) {
          rawCalls.push({ action, params });
        },
      },
    },
  };

  const k = await execGuildKick(session, '10001', '20002', false);
  assert.equal(k.ok, true);
  const d = await execDeleteMessage(session, '10001', 'msg-123');
  assert.equal(d.ok, true);
  assert.equal(rawCalls[0].action, 'set_group_kick');
  assert.equal(rawCalls[1].action, 'delete_msg');
});

test('guild-actions: 拉取群成员并按昵称/群名片/QQ 模糊匹配', async () => {
  const session = {
    platform: 'onebot',
    bot: {
      selfId: '777777',
      internal: {
        async getGroupMemberList() {
          return [
            { user_id: 11111, nickname: 'Demon', card: '群友Demon', role: 'member' },
            { user_id: 22222, nickname: 'Nestim', card: '鱼爹', role: 'owner' },
          ];
        },
      },
    },
  };
  const fetched = await fetchGroupMembers(session, '10001');
  assert.equal(fetched.ok, true);
  const hits = filterGroupMembers(fetched.members, 'demon');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].userId, '11111');
});
