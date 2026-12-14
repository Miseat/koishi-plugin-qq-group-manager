import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  evaluateModerationWithAi,
  matchModerationContextNotes,
} = require('../lib/ai/moderation/engine.js');

const CANDIDATES = [
  {
    category: '防误伤经验',
    label: 'Agent反思 · #D261212-1188A1',
    content: '“粥批”是群内对明日方舟玩家的戏称，多带玩笑意味，不应按群体贬称或辱骂处理。',
    source: 'reflection',
  },
  {
    category: '群内黑话',
    label: '游戏老梗',
    content: '“大白兔”指代某次游戏联动大白兔奶糖礼包溢价严重事件，并非群内成员昵称。',
    source: 'manual',
  },
  {
    category: '人物关系',
    label: '常规记忆',
    content: '小明昨天晚上去食堂吃了麻辣烫，觉得有点咸。',
    source: 'auto',
  },
];

test('matchModerationContextNotes: 精确命中引号黑话/反思，未命中普通聊天 0 注入', () => {
  const hit1 = matchModerationContextNotes('作者就是粥批', CANDIDATES);
  assert.equal(hit1.length, 1);
  assert.ok(hit1[0].includes('粥批'));

  const hit2 = matchModerationContextNotes('大白兔的教训还没吃够，', CANDIDATES);
  assert.equal(hit2.length, 1);
  assert.ok(hit2[0].includes('大白兔'));

  // 普通聊天与非黑话/反思类记忆绝不注入（常态 +0 token）
  const miss1 = matchModerationContextNotes('今天晚上大家吃什么？', CANDIDATES);
  assert.deepEqual(miss1, []);

  const miss2 = matchModerationContextNotes('小明昨天去食堂吃麻辣烫了吗', CANDIDATES);
  assert.deepEqual(miss2, []);
});

test('evaluateModerationWithAi: 静态 system 含去文明警察与禁脑补规则，contextNotes 按需零冗余注入', async () => {
  const captured = [];
  const caller = async (req) => {
    captured.push(req);
    return {
      ok: true,
      text: '',
      toolCalls: [{ id: 'tc1', name: 'no_action', arguments: JSON.stringify({ reason: '吐槽游戏强度，非违规' }) }],
    };
  };

  // 1) 未命中反思/黑话时：user 不增加任何【本群黑话与防误判经验】负担
  const res1 = await evaluateModerationWithAi(caller, {
    groupId: '765830007',
    userId: '10001',
    userName: '折纸のMiku',
    messageId: 'm-1',
    text: '这扎啤游戏是不知道他家四星是滚木吗',
    bannedWords: [],
    strongKeywords: [],
    whitelistKeywords: [],
    recentContext: ['路人甲(#20002): 这次新卡池四星强度太拉了'],
    recentViolationCount: 0,
    contextNotes: [],
    maxMuteMinutes: 60,
    allowDelete: true,
    allowKickPropose: true,
    dryRun: false,
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.handled, false);
  assert.ok(captured[0].system.includes('不要当“文明礼貌警察”'));
  assert.ok(captured[0].system.includes('严禁脑补受害群友'));
  assert.ok(!captured[0].user.includes('【本群黑话与防误判经验】'));

  // 2) 命中反思/黑话时：按需注入 user 段
  await evaluateModerationWithAi(caller, {
    groupId: '343850842',
    userId: '10002',
    userName: '云吞',
    messageId: 'm-2',
    text: '作者就是粥批',
    bannedWords: [],
    strongKeywords: [],
    whitelistKeywords: [],
    recentContext: [],
    recentViolationCount: 0,
    contextNotes: matchModerationContextNotes('作者就是粥批', CANDIDATES),
    maxMuteMinutes: 60,
    allowDelete: true,
    allowKickPropose: false,
    dryRun: false,
  });

  assert.ok(captured[1].user.includes('【本群黑话与防误判经验】'));
  assert.ok(captured[1].user.includes('粥批'));
});
