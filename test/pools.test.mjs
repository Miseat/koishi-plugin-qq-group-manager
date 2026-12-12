import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  toneOf,
  typeOf,
  poolOfCategory,
  buildPools,
  selectContext,
  renderTag,
  tagRecord,
} = require('../lib/ai/pools.js');
const { buildUserPrompt, buildSystemPrompt } = require('../lib/ai/prompt.js');

function rec(id, text, at, extra = {}) {
  return {
    id,
    userId: '10001',
    name: '甲',
    role: 'member',
    text,
    images: [],
    mentions: [],
    atBot: false,
    self: false,
    at,
    ...extra,
  };
}

const NOW = new Date('2026-12-03T14:30:00+08:00').getTime();

const ANCHORS = [
  { index: 0, text: '人物关系：大嫂是群主，玩绝区零', category: '人物关系' },
  { index: 1, text: '偏好立场：Demon 喜欢原神，常和 Nestim 争', category: '偏好立场' },
  { index: 2, text: '长期话题：每周五晚上固定开黑打排位', category: '长期话题' },
];

test('语气识别：生气/调侃/低落/友好/认真', () => {
  assert.equal(toneOf('你是不是傻逼啊'), 'angry');
  assert.equal(toneOf('哈哈哈哈笑死我了'), 'tease');
  assert.equal(toneOf('今天真的好累，想哭'), 'sad');
  assert.equal(toneOf('谢谢老板，辛苦了'), 'warm');
  assert.equal(toneOf('请问这个怎么配置？'), 'serious');
  assert.equal(toneOf('今天天气不错'), 'neutral');
});

test('类型识别：提问/链接/图片/接梗', () => {
  assert.equal(typeOf(rec('a', '这个怎么弄？', NOW), 'serious'), '提问');
  assert.equal(typeOf(rec('b', '看 https://example.com', NOW), 'neutral'), '链接');
  assert.equal(typeOf(rec('c', '', NOW, { images: [{ url: 'x' }] }), 'neutral'), '图片');
  assert.equal(typeOf(rec('d', '哈哈哈就这', NOW), 'tease'), '接梗');
});

test('记忆分类映射到三个记忆池，其余进杂聊池', () => {
  assert.equal(poolOfCategory('人物关系'), 0);
  assert.equal(poolOfCategory('偏好立场'), 1);
  assert.equal(poolOfCategory('长期话题'), 2);
  assert.equal(poolOfCategory('其他'), 2);

  const { tag, pool } = tagRecord(rec('m1', '大嫂最近还在玩绝区零吗', NOW), ANCHORS, NOW);
  assert.equal(pool, 0);
  assert.equal(tag.topic, '人物关系');
  assert.equal(tag.topicId, 'mem:0');

  const misc = tagRecord(rec('m2', '今天食堂的饭好难吃', NOW), ANCHORS, NOW);
  assert.equal(misc.pool, 3);
  assert.equal(misc.tag.topic, '杂聊');
});

test('四个池按标签分布，条数对得上', () => {
  const records = [
    rec('1', '大嫂是群主吗', NOW - 60_000),
    rec('2', 'Demon 又吹原神了', NOW - 50_000),
    rec('3', '周五晚上开黑吗', NOW - 40_000),
    rec('4', '今天食堂真难吃', NOW - 30_000),
    rec('5', '随便聊聊', NOW - 20_000),
  ];
  const pools = buildPools(records, ANCHORS, NOW);
  assert.equal(pools.pools.length, 4);
  assert.equal(pools.counts.reduce((a, b) => a + b, 0), records.length);
  assert.equal(pools.counts[0], 1);
  assert.equal(pools.counts[1], 1);
  assert.equal(pools.counts[2], 1);
  assert.equal(pools.counts[3], 2);
});

test('选上下文：最近几条必留，相关旧消息能捞回来，无关旧消息被丢掉', () => {
  const records = [
    rec('old-relevant', '学生会例会几点开？', NOW - 3_600_000),
    rec('old-noise-1', '今天食堂真难吃', NOW - 3_000_000),
    rec('old-noise-2', '有人打游戏吗', NOW - 2_000_000),
    rec('old-noise-3', '晚安', NOW - 1_000_000),
    rec('recent-1', '在吗', NOW - 300_000),
    rec('recent-2', '问个事', NOW - 200_000),
    rec('current', '学生会例会改到几点了？', NOW),
  ];
  const anchors = [{ index: 0, text: '约定事件：学生会例会每周一 19:00 在办公楼 302', category: '约定事件' }];
  const context = selectContext(records, anchors, records[6], NOW, { recentKeep: 2, relevant: 2, max: 5 });
  const ids = context.records.map((item) => item.id);
  assert.ok(ids.includes('current'), '当前消息要在结果里');
  assert.ok(ids.includes('recent-1') && ids.includes('recent-2'), '最近两条必留');
  assert.ok(ids.includes('old-relevant'), '和当前话题相关的旧消息应被捞回');
  assert.ok(!ids.includes('old-noise-3'), '无关旧消息应被丢掉');
  assert.ok(context.records.length <= 5);
  assert.ok(context.toneHint.includes('认真'));
});

test('标签渲染成紧凑四段', () => {
  const tag = {
    time: '14:05',
    band: '今天',
    topic: '人物关系',
    topicId: 'mem:0',
    tone: 'tease',
    toneLabel: '调侃',
    type: '接梗',
  };
  assert.equal(renderTag(tag), '[今天][人物关系][调侃][接梗]');
});

test('提示词：带标签时解释标签且不泄露算法，语气提示单独成段', () => {
  const current = rec('c1', '哈哈哈你是不是傻', NOW);
  const tag = tagRecord(current, [], NOW).tag;
  const tags = new Map([[current.id, tag]]);
  const input = {
    selfName: 'bot',
    persona: '',
    groupId: '1',
    records: [current],
    current,
    mention: false,
    followup: false,
    allowPass: true,
    memories: [],
    maxReplyChars: 60,
    tags,
    toneHint: '当前这条在发火或对骂。',
    topicLine: '最近在聊：人物关系(2)。',
  };
  const user = buildUserPrompt(input);
  assert.ok(user.includes('开头方括号依次是：相对日、话题、语气、类型'));
  assert.ok(user.includes('【当前语境】'));
  assert.ok(user.includes('[今天]'));
  assert.ok(user.includes('当前这条在发火或对骂'));
  assert.ok(!user.includes('四个池'), '不能把分池算法写进提示词');
});

// ---------------------------------------------------------------- 引擎集成

const { AiEngine } = require('../lib/ai/engine.js');

function engineConfig(overrides = {}) {
  return {
    platformFilter: ['onebot'],
    command: '[bot]',
    enableAiReply: true,
    aiReplyRequireGroupRule: false,
    groupRules: [],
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
    aiApiKey: 'test-key',
    aiWebSearchEnabled: false,
    aiEnableFollowupAfterMention: false,
    aiDebugPrompt: false,
    enableMemory: true,
    memoryInAi: true,
    ...overrides,
  };
}

function engineHost(config, memoryText) {
  return {
    config,
    logger: { info() {}, warn() {} },
    getOneBotApi: () => null,
    toGroupId: () => 1,
    extractImages: () => [],
    resolveImage: async () => '',
    sendReply: async () => {},
    readMemoryFile: async () => memoryText,
  };
}

function engineSession(text) {
  return {
    platform: 'onebot',
    guildId: '1',
    userId: '320557068',
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    content: text,
    elements: [{ type: 'text', attrs: { content: text } }],
    bot: { selfId: '3080427057' },
    timestamp: NOW,
    author: { nick: '冬木', name: 'qq-nick', roles: [] },
  };
}

test('引擎：记忆库开启时，块级裁剪模式注入语境概括，关闭块级裁剪时保留逐条行首标签', async () => {
  const memory = '## 2026/12/01 10:00:00 · 自动归纳 · 人物关系\n大嫂是群主，玩绝区零';
  const provider = { calls: [], async chat(request) { this.calls.push(request); return { ok: true, text: '是啊' }; } };
  // 默认块级裁剪模式：不加每轮波动的行首标签以保 KV Cache，保留【当前语境】话题与语气提示
  const engine = new AiEngine(engineHost(engineConfig(), memory), { provider });
  await engine.handle(engineSession('大嫂最近还在玩绝区零吗？'));
  assert.equal(provider.calls.length, 1);
  assert.match(provider.calls[0].user, /【当前语境】/);
  assert.match(provider.calls[0].user, /最近在聊：人物关系/);
  assert.doesNotMatch(provider.calls[0].user, /\[人物关系\]/);

  // 旧版分池模式（aiContextChunked=false）：仍保留逐条行首标签
  const legacyProvider = { calls: [], async chat(request) { this.calls.push(request); return { ok: true, text: '是啊' }; } };
  const legacyEngine = new AiEngine(engineHost(engineConfig({ aiContextChunked: false }), memory), { provider: legacyProvider });
  await legacyEngine.handle(engineSession('大嫂最近还在玩绝区零吗？'));
  assert.equal(legacyProvider.calls.length, 1);
  assert.match(legacyProvider.calls[0].user, /\[人物关系\]/);
});

test('引擎：记忆库关闭时不做话题分区', async () => {
  const memory = '## 2026/12/01 10:00:00 · 自动归纳 · 人物关系\n大嫂是群主，玩绝区零';
  const provider = { calls: [], async chat(request) { this.calls.push(request); return { ok: true, text: '是啊' }; } };
  const engine = new AiEngine(engineHost(engineConfig({ enableMemory: false }), memory), { provider });
  await engine.handle(engineSession('大嫂最近还在玩绝区零吗？'));
  assert.equal(provider.calls.length, 1);
  assert.doesNotMatch(provider.calls[0].user, /\[人物关系\]/);
  assert.doesNotMatch(provider.calls[0].user, /最近在聊：/);
});
