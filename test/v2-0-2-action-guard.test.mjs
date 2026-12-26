import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  detectUnverifiedActionClaim,
  isToolTraceSucceeded,
} = require('../lib/ai/agent/action-guard');
const { AiEngine } = require('../lib/ai/engine');

test('isToolTraceSucceeded: 拦截 ok=true 但业务 JSON 返回 ok=false 的伪成功', () => {
  assert.equal(isToolTraceSucceeded({ name: 'save_memory', ok: true, resultSnippet: '{"ok":true,"saved":"x"}' }), true);
  assert.equal(isToolTraceSucceeded({ name: 'save_memory', ok: true, resultSnippet: '{"ok":false,"error":"db locked"}' }), false);
  assert.equal(isToolTraceSucceeded({ name: 'save_memory', ok: true, resultSnippet: '{"ok": false, "error": "trunc' }), false);
  assert.equal(isToolTraceSucceeded({ name: 'save_memory', ok: false, resultSnippet: '{"ok":true}' }), false);
  assert.equal(isToolTraceSucceeded(null), false);
});

test('action-guard: 覆盖 memory_save / memory_read / web / 口语变体拦截与正常回忆放行', () => {
  // memory_save 幻觉
  for (const text of [
    '好的，已经帮你记进记忆库了！',
    '已写入长期记忆',
    '已经记在小本本里了',
    '已记录在记忆中',
    '记忆库里已经存好了',
  ]) {
    const res = detectUnverifiedActionClaim(text, []);
    assert.equal(res.claimed, true, `should block: ${text}`);
    assert.equal(res.actionKind, 'memory_save', `kind mismatch: ${text}`);
    assert.deepEqual(res.requiredTools, ['save_memory']);
  }

  // 调用 save_memory 且真正成功时放行
  assert.equal(
    detectUnverifiedActionClaim('好的，已经帮你记进记忆库了！', [
      { name: 'save_memory', ok: true, resultSnippet: '{"ok":true,"saved":"周五开黑"}' },
    ]).claimed,
    false,
  );

  // 调用 save_memory 但业务返回 ok=false 时依然拦截
  assert.equal(
    detectUnverifiedActionClaim('好的，已经帮你记进记忆库了！', [
      { name: 'save_memory', ok: true, resultSnippet: '{"ok":false,"error":"写入失败"}' },
    ]).claimed,
    true,
  );

  // 正常口语回忆与否定陈述不误拦
  for (const text of [
    '我记得你昨天说过想打游戏',
    '当前没有写入记忆的权限，没法帮你记进记忆库',
    '我还没查过记忆库',
  ]) {
    assert.equal(detectUnverifiedActionClaim(text, []).claimed, false, `should allow: ${text}`);
  }

  // memory_read 幻觉
  const readHit = detectUnverifiedActionClaim('我刚查了记忆库，里面没有这条', []);
  assert.equal(readHit.claimed, true);
  assert.equal(readHit.actionKind, 'memory_read');
  assert.equal(
    detectUnverifiedActionClaim('我刚查了记忆库，里面没有这条', [
      { name: 'search_memory', ok: true, resultSnippet: '{"ok":true,"items":[]}' },
    ]).claimed,
    false,
  );

  // web 幻觉
  const webHit = detectUnverifiedActionClaim('我刚联网搜了一下，明天晴天', []);
  assert.equal(webHit.claimed, true);
  assert.equal(webHit.actionKind, 'web');
  assert.equal(
    detectUnverifiedActionClaim('我刚联网搜了一下，明天晴天', [
      { name: 'web_search', ok: true, resultSnippet: '{"ok":true}' },
    ]).claimed,
    false,
  );

  // 公告 / 互动口语变体
  assert.equal(detectUnverifiedActionClaim('把群公告发了！', []).actionKind, 'notice');
  assert.equal(detectUnverifiedActionClaim('公告已发', []).actionKind, 'notice');
  assert.equal(detectUnverifiedActionClaim('已经给小明点过赞啦', []).actionKind, 'fun');
  assert.equal(detectUnverifiedActionClaim('已经戳过他了', []).actionKind, 'fun');
});

function createMockHost({ isAdmin, savedMemories, sentReplies, providerImpl }) {
  const engine = new AiEngine({
    config: {
      enableAiReply: true,
      enableMemory: true,
      aiAgenticMemoryEnabled: true,
      aiWebSearchEnabled: false,
      aiMessageThreshold: 1,
      aiRandomReplyProbability: 1,
      aiMinReplyIntervalSeconds: 0,
      aiAgentName: 'bot',
      aiApiKey: 'test-key',
      aiModel: 'mock-model',
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    getOneBotApi: () => null,
    toGroupId: () => 123456,
    extractImages: () => [],
    resolveImage: async () => '',
    sendReply: async (_session, text) => {
      sentReplies.push(text);
    },
    readMemoryFile: async () => '',
    saveMemoryToFile: async (userId, content, scope, label) => {
      savedMemories.push({ userId, content, scope, label });
      return content;
    },
    buildChatAdminTools: async () => (isAdmin
      ? [{ name: 'mute_member', description: 'mute', parameters: { type: 'object', properties: {} }, execute: async () => '{"ok":true}' }]
      : []),
    buildChatCommonTools: async () => ({
      tools: [],
      readToolsEnabled: false,
      funToolsEnabled: false,
    }),
  });
  engine.provider = { chat: providerImpl };
  return engine;
}

test('AiEngine: 管理员说记住某事，首次口嗨未调工具 -> 触发 action-guard-retry 真正调用 save_memory', async () => {
  const savedMemories = [];
  const sentReplies = [];
  let callCount = 0;

  const engine = createMockHost({
    isAdmin: true,
    savedMemories,
    sentReplies,
    providerImpl: async (req) => {
      callCount += 1;
      // 第 1 次：幻觉声称已记进记忆库但未调工具
      if (callCount === 1) {
        return { ok: true, text: '好嘞，已经帮你记进记忆库了！', toolCalls: [], usage: {} };
      }
      // 第 2 次（补救轮）：模型被纠偏后真正调用 save_memory
      if (callCount === 2) {
        assert.ok(
          req.tools.some((t) => (t?.function?.name || t?.name) === 'save_memory'),
          'retry should include save_memory tool',
        );
        return {
          ok: true,
          text: '',
          toolCalls: [{ id: 'tc-1', name: 'save_memory', arguments: JSON.stringify({ content: '每周五晚上八点开黑', category: '约定' }) }],
          usage: {},
        };
      }
      // 第 3 次：工具执行完成后正常作答
      return { ok: true, text: '已经记进记忆库了：每周五晚上八点开黑。', toolCalls: [], usage: {} };
    },
  });

  const session = {
    platform: 'onebot',
    guildId: '123456',
    userId: '10001',
    username: '群主',
    messageId: 'm1',
    content: '@bot 记住每周五晚上八点开黑',
    elements: [{ type: 'at', attrs: { id: '99999' } }, { type: 'text', attrs: { content: ' 记住每周五晚上八点开黑' } }],
    selfId: '99999',
  };
  await engine.handle(session);

  assert.equal(savedMemories.length, 1);
  assert.equal(savedMemories[0].content, '每周五晚上八点开黑');
  assert.equal(savedMemories[0].label, '手动录入 · 约定');
  assert.equal(sentReplies.length, 1);
  assert.match(sentReplies[0], /已经记进记忆库了/);
});

test('AiEngine: 普通成员无 save_memory 权限时口嗨声称写入记忆库 -> 直接纠偏拦截不假装', async () => {
  const savedMemories = [];
  const sentReplies = [];
  let callCount = 0;

  const engine = createMockHost({
    isAdmin: false,
    savedMemories,
    sentReplies,
    providerImpl: async () => {
      callCount += 1;
      return { ok: true, text: '好的，已经帮你记进记忆库了！', toolCalls: [], usage: {} };
    },
  });

  const session = {
    platform: 'onebot',
    guildId: '123456',
    userId: '20002',
    username: '普通群友',
    messageId: 'm2',
    content: '@bot 帮我记进记忆库：我明天请假',
    elements: [{ type: 'at', attrs: { id: '99999' } }, { type: 'text', attrs: { content: ' 帮我记进记忆库：我明天请假' } }],
    selfId: '99999',
  };
  await engine.handle(session);

  assert.equal(callCount, 1, 'no tool available -> should replace directly without retrying');
  assert.equal(savedMemories.length, 0);
  assert.equal(sentReplies.length, 1);
  assert.match(sentReplies[0], /没有写入长期记忆的权限/);
});

test('AiEngine: send_message 试图绕过护栏发送未调工具的幻觉消息 -> 拒绝发送', async () => {
  const savedMemories = [];
  const sentReplies = [];
  let callCount = 0;

  const engine = createMockHost({
    isAdmin: true,
    savedMemories,
    sentReplies,
    providerImpl: async (req) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          text: '',
          toolCalls: [{ id: 'sm-1', name: 'send_message', arguments: JSON.stringify({ text: '已经帮你记进记忆库了！' }) }],
          usage: {},
        };
      }
      // 校验 tool 返回里确实拦截了 send_message
      const toolMsg = (req.messages || []).find((m) => m.role === 'tool');
      assert.ok(toolMsg && String(toolMsg.content).includes('禁止未调工具声称已执行'), `expected send_message guard block, got: ${JSON.stringify(toolMsg)}`);
      return { ok: true, text: '还没调用写入工具，我先不瞎说。', toolCalls: [], usage: {} };
    },
  });

  const session = {
    platform: 'onebot',
    guildId: '123456',
    userId: '10001',
    username: '群主',
    messageId: 'm3',
    content: '@bot 记住这件事',
    elements: [{ type: 'at', attrs: { id: '99999' } }, { type: 'text', attrs: { content: ' 记住这件事' } }],
    selfId: '99999',
  };
  await engine.handle(session);

  assert.equal(savedMemories.length, 0);
  assert.equal(sentReplies.length, 1);
  assert.match(sentReplies[0], /还没调用写入工具/);
});
