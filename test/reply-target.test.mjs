import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildReplyPrompt } = require('../lib/ai/prompt.js');
const { parseReplyTarget, resolveReplyTarget } = require('../lib/ai/reply-target.js');
const { AiEngine } = require('../lib/ai/engine.js');

const GROUP = '1103369527';

function rec(overrides = {}) {
  return {
    id: 'x',
    userId: '1',
    name: '群友',
    role: 'member',
    text: '内容',
    images: [],
    mentions: [],
    atBot: false,
    self: false,
    at: Date.now(),
    ...overrides,
  };
}

function promptInput(overrides = {}) {
  const current = rec({ id: 'cur', userId: '2', name: '冬木', role: 'admin', text: '明天几点开会？' });
  return {
    selfName: 'MeowBot',
    persona: '',
    groupId: GROUP,
    records: [
      rec({ id: 'a', userId: '3', name: '段云翔', text: '借号这种事' }),
      rec({ id: 'b', userId: '4', name: '小明', text: '哈哈哈' }),
      current,
    ],
    current,
    mention: false,
    followup: false,
    allowPass: true,
    memories: [],
    maxReplyChars: 80,
    ...overrides,
  };
}

test('提示词给每条消息编号，并带上 QQ 号与消息 id', () => {
  const { user, indexMap } = buildReplyPrompt(promptInput());
  assert.match(user, /\[#1\][^\n]*段云翔\(成员#3\) \[id=a\]/);
  assert.match(user, /\[#2\][^\n]*小明\(成员#4\) \[id=b\]/);
  assert.match(user, /\[#3\][^\n]*冬木\(管理员#2\) \[id=cur\]/);
  assert.match(user, /当前消息.*索引 #3/);
  assert.equal(indexMap.get(1).id, 'a');
  assert.equal(indexMap.get(3).id, 'cur');
});

test('解析 <reply to>：支持引号、无引号、缺少闭合标签', () => {
  assert.deepEqual(parseReplyTarget('<reply to="#3">你好</reply>'), {
    text: '你好',
    index: 3,
    explicit: true,
  });
  assert.deepEqual(parseReplyTarget("<reply to='3'>你好"), {
    text: '你好',
    index: 3,
    explicit: true,
  });
  assert.deepEqual(parseReplyTarget('普通回复'), {
    text: '普通回复',
    explicit: false,
  });
});

test('解析 <reply to>：标签外内容与空标签兜底', () => {
  assert.equal(parseReplyTarget('前缀 <reply to="#2">正文</reply> 后缀').text, '正文');
  assert.equal(parseReplyTarget('<reply to="#2"></reply> 兜底正文').text, '兜底正文');
});

test('校验目标：未知索引 / 自己 / 指令都回退当前消息', () => {
  const current = rec({ id: 'cur' });
  const older = rec({ id: 'old' });
  const self = rec({ id: 'self', self: true });
  const command = rec({ id: 'cmd', command: true });
  const map = new Map([[1, older], [2, current], [3, self], [4, command]]);

  assert.equal(resolveReplyTarget(map, current, 1).record.id, 'old');
  assert.equal(resolveReplyTarget(map, current, 99).record.id, 'cur');
  assert.equal(resolveReplyTarget(map, current, 99).reason, 'unknown-index');
  assert.equal(resolveReplyTarget(map, current, 3).record.id, 'cur');
  assert.equal(resolveReplyTarget(map, current, 3).reason, 'self');
  assert.equal(resolveReplyTarget(map, current, 4).reason, 'command');
  assert.equal(resolveReplyTarget(map, current).reason, 'implicit-current');
});

// ---------------------------------------------------------------- 引擎集成

function makeConfig(overrides = {}) {
  return {
    platformFilter: ['onebot'],
    command: '[bot]',
    enableAiReply: true,
    aiReplyRequireGroupRule: false,
    groupRules: [],
    aiReplyMode: 'threshold',
    aiMessageThreshold: 1,
    aiRandomReplyProbability: 1,
    aiMinReplyIntervalSeconds: 0,
    aiContextWindow: 20,
    aiAgentName: 'MeowBot',
    aiSystemPrompt: '你是群友，说话自然。',
    aiActivePersona: '',
    aiPersonas: [],
    aiTemperature: 0.8,
    aiMaxOutputTokens: 200,
    aiMaxReplyChars: 80,
    aiEnableImageRecognition: false,
    aiImageMaxCount: 0,
    aiImageBudgetMs: 1000,
    aiApiKey: 'test-key',
    aiBaseUrl: 'https://api.deepseek.com',
    aiWebSearchEnabled: false,
    aiWebSearchMode: 'auto',
    aiWebSearchMaxResults: 3,
    aiWebSearchTimeoutMs: 1000,
    aiWebSearchMaxPerHour: 10,
    aiWebSearchCacheMinutes: 10,
    aiEnableFollowupAfterMention: false,
    aiDebugPrompt: false,
    enableMemory: false,
    memoryInAi: false,
    ...overrides,
  };
}

function makeHost(config) {
  const sent = [];
  return {
    config,
    logger: { info() {}, warn() {} },
    sent,
    getOneBotApi: () => null,
    toGroupId: () => Number(GROUP),
    extractImages: () => [],
    resolveImage: async () => '',
    sendReply: async (session, text, options) => {
      sent.push({ messageId: session.messageId, text, options });
    },
    readMemoryFile: async () => '',
  };
}

function makeProvider(reply) {
  return {
    calls: [],
    async chat(request) {
      this.calls.push(request);
      return { ok: true, text: reply };
    },
  };
}

let seq = 0;
function session(text, overrides = {}) {
  seq += 1;
  return {
    platform: 'onebot',
    guildId: GROUP,
    userId: '320557068',
    messageId: `m-${seq}`,
    content: text,
    elements: [{ type: 'text', attrs: { content: text } }],
    bot: { selfId: '3080427057' },
    timestamp: Date.now(),
    author: { nick: '冬木', name: 'qq-nick', roles: [{ id: 'admin' }] },
    ...overrides,
  };
}

test('引擎：模型指定索引时，引用对应历史消息并写回自身上下文', async () => {
  const config = makeConfig();
  const provider = makeProvider('<reply to="#1">收到，明天九点</reply>');
  const host = makeHost(config);
  const engine = new AiEngine(host, { provider });

  const first = session('明天几点开会？');
  await engine.record(first);
  const second = session('还是九点吗');
  await engine.handle(second);

  assert.equal(host.sent.length, 1);
  assert.equal(host.sent[0].text, '收到，明天九点');
  assert.equal(host.sent[0].options?.quoteId, first.messageId);

  const self = engine.state.get(`onebot:${GROUP}`).records.find((item) => item.self);
  assert.ok(self, '应写回自身回复');
  assert.equal(self.quote?.id, first.messageId, '自身回复应记录引用目标');
});

test('引擎：索引非法时回退当前消息，不引用错误目标', async () => {
  const config = makeConfig();
  const provider = makeProvider('<reply to="#99">好的</reply>');
  const host = makeHost(config);
  const engine = new AiEngine(host, { provider });

  const current = session('在吗');
  await engine.handle(current);

  assert.equal(host.sent.length, 1);
  assert.equal(host.sent[0].text, '好的');
  assert.equal(host.sent[0].options, undefined, '非法索引不应强制引用');
});

test('引擎：不写标签时默认回复当前消息，不强制引用', async () => {
  const config = makeConfig();
  const provider = makeProvider('在的');
  const host = makeHost(config);
  const engine = new AiEngine(host, { provider });

  const current = session('在吗');
  await engine.handle(current);

  assert.equal(host.sent.length, 1);
  assert.equal(host.sent[0].options, undefined);
});
