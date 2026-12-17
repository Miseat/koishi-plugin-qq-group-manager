import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyIntent } = require('../lib/ai/agent/intent-router.js');
const { evaluateModerationWithAi } = require('../lib/ai/moderation/engine.js');
const { reflectOnRevokedDecision, reflectOnDialogue } = require('../lib/ai/agent/reflection.js');
const { ChatProvider } = require('../lib/ai/provider.js');

test('intent-router: 管理员日常闲聊/普通问答不挂载 adminTools，仅群管与记忆维护意图返回 suggestAdminTools=true', () => {
  // 管理员普通提问 / 闲聊 / 查历史：suggestAdminTools 必须为 false，保证与普通群友 5 工具前缀一致
  const qa = classifyIntent({ text: '今天晚上吃什么比较好？', mention: true, isAdmin: true });
  assert.equal(qa.intent, 'direct_qa');
  assert.equal(qa.suggestAdminTools, false);

  const memQuery = classifyIntent({ text: '你还记得上周咱们约好几点开黑吗', mention: true, isAdmin: true });
  assert.equal(memQuery.intent, 'memory_query');
  assert.equal(memQuery.suggestAdminTools, false);

  const follow = classifyIntent({ text: '那明天天气怎么样', followup: true, isAdmin: true });
  assert.equal(follow.intent, 'followup');
  assert.equal(follow.suggestAdminTools, false);

  // 管理员要求整理/压缩/归纳记忆：必须命中 admin_command 且 suggestAdminTools=true
  const org = classifyIntent({ text: '把本群记忆整理一下', mention: true, isAdmin: true });
  assert.equal(org.intent, 'admin_command');
  assert.equal(org.suggestAdminTools, true);

  const sum = classifyIntent({ text: '总结归纳一下刚才聊的内容到记忆里', mention: true, isAdmin: true });
  assert.equal(sum.intent, 'admin_command');
  assert.equal(sum.suggestAdminTools, true);

  // 普通成员说同样的话绝不给 suggestAdminTools
  const nonAdminOrg = classifyIntent({ text: '把本群记忆整理一下', mention: true, isAdmin: false });
  assert.equal(nonAdminOrg.suggestAdminTools, false);
});

test('evaluateModerationWithAi: 批量送审支持 target_index 精准定位违规消息且默认开启 disableThinking', async () => {
  const captured = [];
  const caller = async (req) => {
    captured.push(req);
    return {
      ok: true,
      text: '',
      toolCalls: [
        { id: 'c1', name: 'delete_message', arguments: JSON.stringify({ reason: '兼职引流广告', target_index: 2 }) },
        { id: 'c2', name: 'mute_member', arguments: JSON.stringify({ minutes: 15, reason: '发送兼职刷单引流', target_index: 2 }) },
      ],
    };
  };

  const decision = await evaluateModerationWithAi(caller, {
    groupId: '765830007',
    userId: '10003',
    userName: '路人丙',
    messageId: 'm3',
    text: '今天吃啥\n加微刷单日结300\n我也饿了',
    batchItems: [
      { index: 1, userId: '10001', userName: '路人甲', messageId: 'm1', text: '今天吃啥', recentViolationCount: 0 },
      { index: 2, userId: '10002', userName: '广告号', messageId: 'm2', text: '绿泡泡进裙领资料', recentViolationCount: 1 },
      { index: 3, userId: '10003', userName: '路人丙', messageId: 'm3', text: '我也饿了', recentViolationCount: 0 },
    ],
    bannedWords: ['刷单'],
    strongKeywords: [],
    whitelistKeywords: [],
    recentContext: [],
    recentViolationCount: 0,
    maxMuteMinutes: 60,
    allowDelete: true,
    allowKickPropose: true,
    dryRun: false,
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].disableThinking, true);
  assert.ok(captured[0].user.includes('【待审消息批次（共 3 条，编号 #1~#3）】'));
  assert.ok(captured[0].user.includes('[#2] 广告号（QQ: 10002'));
  assert.equal(decision.ok, true);
  assert.equal(decision.handled, true);
  assert.equal(decision.action, 'mute');
  assert.equal(decision.deleteMessage, true);
  assert.equal(decision.targetIndex, 2);
});

test('reflection: 撤销反思与对话反思默认开启 disableThinking 且 maxTokens=500 防截断', async () => {
  const reqs = [];
  const caller = async (req) => {
    reqs.push(req);
    return {
      ok: true,
      text: JSON.stringify({ shouldRemember: true, category: '群内黑话', note: '“大白兔”指游戏礼包溢价梗，非群友昵称' }),
    };
  };

  const r1 = await reflectOnRevokedDecision(caller, {
    decisionId: 'D1',
    groupId: '765830007',
    userName: '测试',
    action: 'warn',
    snippet: '大白兔的教训还没吃够',
    originalReason: '挑衅群友',
    revokeReason: '游戏黑话误判',
  });
  assert.equal(r1.ok, true);
  assert.equal(reqs[0].disableThinking, true);
  assert.equal(reqs[0].maxTokens, 500);

  const r2 = await reflectOnDialogue(caller, {
    groupId: '765830007',
    signal: { trigger: 'user_correction', userText: '不是这个意思，大白兔说的是礼包', previousBotReply: '你说糖果吗' },
  });
  assert.equal(r2.ok, true);
  assert.equal(reqs[1].disableThinking, true);
  assert.equal(reqs[1].maxTokens, 500);
});

test('ChatProvider: disableThinking 发送 thinking.disabled，遇到不支持的模型自动降级重试并记忆', async () => {
  const origFetch = globalThis.fetch;
  const bodies = [];
  try {
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.model === 'legacy-model' && body.thinking) {
        return {
          ok: false,
          status: 400,
          statusText: 'Bad Request',
          async json() {
            return { error: { message: 'Unrecognized request argument supplied: thinking' } };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{ message: { content: 'NONE' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          };
        },
      };
    };

    const provider = new ChatProvider({
      aiProvider: 'openai-compatible',
      aiApiKey: 'test-key',
      aiBaseUrl: 'https://api.deepseek.com',
      aiModel: 'deepseek-flash',
    });

    // 1. 支持 thinking 参数的模型：一次成功，携带 thinking: { type: 'disabled' }
    const res1 = await provider.chat({
      system: 'sys',
      user: 'u',
      disableThinking: true,
    });
    assert.equal(res1.ok, true);
    assert.deepEqual(bodies[0].thinking, { type: 'disabled' });

    // 2. 不支持 thinking 参数的模型：首次 400 自动剥离重试成功，第二次调用直接省略 thinking
    const res2 = await provider.chat({
      system: 'sys',
      user: 'u',
      model: 'legacy-model',
      disableThinking: true,
    });
    assert.equal(res2.ok, true);
    assert.equal(bodies.length, 3);
    assert.deepEqual(bodies[1].thinking, { type: 'disabled' });
    assert.equal(bodies[2].thinking, undefined);

    const res3 = await provider.chat({
      system: 'sys',
      user: 'u',
      model: 'legacy-model',
      disableThinking: true,
    });
    assert.equal(res3.ok, true);
    assert.equal(bodies.length, 4);
    assert.equal(bodies[3].thinking, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});
