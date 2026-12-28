import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decideQuoteTarget } = require('../lib/ai/reply-target.js');
const { AiEngine } = require('../lib/ai/engine.js');

const GROUP = '1103369527';

function rec(id, userId, name, text, extra = {}) {
  return {
    id,
    userId,
    name,
    role: 'member',
    text,
    at: Date.now(),
    images: [],
    mentions: [],
    mentionSelf: false,
    self: false,
    command: false,
    ...extra,
  };
}

test('smart: 跳过最新噪音句（"？"），精准引用前面相关的问句', () => {
  const r1 = rec('m1', 'u1', '张三', '明天上午九点在三楼开会吗？');
  const r2 = rec('m2', 'u1', '张三', '？');
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '对的，明天九点三楼开会',
    records: [r1, r2],
    current: r2,
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, 'm1');
  assert.equal(d.reason, 'smart-noise-skip');
});

test('smart: 多人群聊跨条精准回溯', () => {
  const r1 = rec('m1', 'u1', '老王', '4060Ti 显卡现在多少钱');
  const r2 = rec('m2', 'u2', '小李', '晚上准备去吃麻辣烫');
  const r3 = rec('m3', 'u3', '阿明', '我也想吃点热乎的');
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '4060Ti 现在大概三千出头',
    records: [r1, r2, r3],
    current: r3,
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, 'm1');
  assert.equal(d.reason, 'smart-cross-msg');
});

test('smart: 同人连发两条吐槽自然插话不乱引', () => {
  const r1 = rec('m1', 'u1', '测试员', '这游戏新版本数值也太离谱了');
  const r2 = rec('m2', 'u1', '测试员', '策划到底有没有测试过新版本数值');
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '确实太离谱了',
    records: [r1, r2],
    current: r2,
  });
  assert.equal(d.shouldQuote, false);
  assert.equal(d.quoteId, '');
  assert.equal(d.reason, 'smart-adjacent-plain');
});

test('smart: 多人群聊最新消息强相关问句自动消歧引用', () => {
  const r1 = rec('m1', 'u1', '小张', '终于下班回家了');
  const r2 = rec('m2', 'u2', '小美', '周末去哪玩比较合适？');
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '周末天气好可以去爬山或露营',
    records: [r1, r2],
    current: r2,
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, 'm2');
  assert.equal(d.reason, 'smart-disambiguate');
});

test('smart: 泛泛接话低相关不引用', () => {
  const r1 = rec('m1', 'u1', '小张', '昨天地铁上看见有人cos蜘蛛侠');
  const r2 = rec('m2', 'u2', '小美', '然后他还帮阿姨拎菜');
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '笑死我了',
    records: [r1, r2],
    current: r2,
  });
  assert.equal(d.shouldQuote, false);
  assert.equal(d.reason, 'smart-low-relevance');
});

test('smart: 单人紧贴对话不机械挂引用', () => {
  const r1 = rec('m1', 'u1', '小张', '你今晚吃啥饭');
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '今晚吃牛肉面加个卤蛋',
    records: [r1],
    current: r1,
  });
  assert.equal(d.shouldQuote, false);
  assert.equal(d.reason, 'smart-adjacent-plain');
});

test('always: 优先引用内容最相关句子而非死板引最后一条', () => {
  const r1 = rec('m1', 'u1', '老王', '4060Ti 显卡现在多少钱');
  const r2 = rec('m2', 'u2', '小李', '晚上去吃麻辣烫');
  const d = decideQuoteTarget({
    mode: 'always',
    replyText: '4060Ti 现在大概三千出头',
    records: [r1, r2],
    current: r2,
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, 'm1');
  assert.equal(d.reason, 'always-best-match');
});

test('AiEngine 集成: 普通文本与 send_message 均按相关性补引；random 模式下泛泛插话带 noQuote', async () => {
  const sent = [];
  const baseConfig = {
    enableAiReply: true,
    aiReplyMode: 'threshold',
    aiMessageThreshold: 1,
    aiRandomReplyProbability: 1,
    aiMinReplyIntervalSeconds: 0,
    aiContextWindow: 20,
    aiAgentName: 'bot',
    aiSystemPrompt: '你是群友',
    aiMaxOutputTokens: 400,
    aiMaxReplyChars: 120,
    aiBurstEnabled: true,
    aiBurstInitialWaitMs: 1000,
    aiBurstMinWaitMs: 500,
    aiBurstDecayFactor: 0.7,
    aiBurstMaxTotalWaitMs: 3000,
    aiBurstMaxMessages: 5,
    aiPreferSendMessageTool: true,
    aiQuoteReplyMode: 'smart',
    aiEnableDirectMentionTrigger: true,
    persistAiState: false,
    aiWebSearchEnabled: false,
    aiAgenticMemoryEnabled: false,
    enableMemory: false,
    memoryInAi: false,
  };
  const makeHost = (cfg) => ({
    config: cfg,
    logger: { info() {}, warn() {}, debug() {} },
    getOneBotApi: () => null,
    toGroupId: () => Number(GROUP),
    extractImages: () => [],
    resolveImage: async () => '',
    readMemoryFile: async () => '',
    sendReply: async (_s, text, opts) => { sent.push({ text, opts }); },
  });
  const mkSession = (id, userId, nick, content, elements) => ({
    platform: 'onebot',
    guildId: GROUP,
    userId,
    messageId: id,
    content,
    elements: elements || [{ type: 'text', attrs: { content } }],
    author: { nick, name: nick, roles: [] },
    bot: { selfId: '999999' },
    timestamp: Date.now(),
  });

  // 场景 1: smart 模式下普通文本回复未写 <reply to>，但内容明显回答更早的老王提问 -> 自动精准引用 m1
  const providerText = {
    async chat() {
      return { ok: true, text: '4060Ti 现在大概三千出头' };
    },
  };
  const engine1 = new AiEngine(makeHost(baseConfig), { provider: providerText });
  try {
    await engine1.record(mkSession('m1', 'u1', '老王', '4060Ti 显卡现在多少钱'));
    await engine1.record(mkSession('m2', 'u2', '小李', '晚上去吃麻辣烫'));
    await engine1.handle(mkSession(
      'm3',
      'u3',
      '阿明',
      '<at id="999999"/> 帮他答一下',
      [{ type: 'at', attrs: { id: '999999' } }, { type: 'text', attrs: { content: ' 帮他答一下' } }],
    ));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].opts?.quoteId, 'm1');
  } finally {
    engine1.dispose();
  }

  // 场景 2: 主动攒批 + send_message 省略 reply_to_message_id，内容回答更早提问 -> 自动精准补引 m1
  sent.length = 0;
  const providerTool1 = {
    async chat() {
      return {
        ok: true,
        text: '',
        toolCalls: [
          { id: 't1', name: 'send_message', arguments: JSON.stringify({ text: '4060Ti 现在大概三千出头' }) },
        ],
      };
    },
  };
  const engine2 = new AiEngine(makeHost(baseConfig), { provider: providerTool1 });
  try {
    await engine2.record(mkSession('m1', 'u1', '老王', '4060Ti 显卡现在多少钱'));
    await engine2.record(mkSession('m2', 'u2', '小李', '晚上去吃麻辣烫'));
    await engine2.handle(mkSession('m3', 'u3', '阿明', '我也想去吃麻辣烫'));
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].opts?.quoteId, 'm1');
  } finally {
    engine2.dispose();
  }

  // 场景 3: random 模式下 send_message 泛泛插话 -> 传 noQuote: true，防止 service.js 私下 50% 强塞引用
  sent.length = 0;
  const providerTool2 = {
    async chat() {
      return {
        ok: true,
        text: '',
        toolCalls: [
          { id: 't2', name: 'send_message', arguments: JSON.stringify({ text: '哈哈真的离谱' }) },
        ],
      };
    },
  };
  const engine3 = new AiEngine(
    makeHost({ ...baseConfig, aiQuoteReplyMode: 'random', aiQuoteReplyProbability: 1 }),
    { provider: providerTool2 },
  );
  try {
    await engine3.handle(mkSession('m10', 'u1', '小张', '今天路上堵车堵了一个小时'));
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].opts?.quoteId, undefined);
    assert.equal(sent[0].opts?.noQuote, true);
  } finally {
    engine3.dispose();
  }
});

test('smart: 拦截模型显式引用纯表情包(含sticker图)并自动回溯同人实质句', () => {
  const r1 = rec('m1', 'u1', '还记得', '医生说拔完牙不能喝酒得忍一个月');
  const r2 = rec('m2', 'u1', '还记得', '[表情]', {
    images: [{ url: 'http://example.com/sticker.gif', ref: 'sticker.gif', sticker: true }],
  });
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '喝酒杀菌是开玩笑的，真别喝，伤口感染了麻烦',
    records: [r1, r2],
    current: r2,
    explicitRecord: r2,
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, 'm1');
  assert.equal(d.reason, 'smart-explicit-rerouted');
});

test('smart: 模型显式引用纯表情包且前面无相关实质句时不挂引用', () => {
  const r1 = rec('m1', 'u2', '路人', '晚饭去吃黄焖鸡');
  const r2 = rec('m2', 'u1', '无底洞', '[表情]', {
    images: [{ url: 'http://example.com/s.png', ref: 's.png', sticker: true }],
  });
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '笑死我了',
    records: [r1, r2],
    current: r2,
    explicitRecord: r2,
  });
  assert.equal(d.shouldQuote, false);
  assert.equal(d.quoteId, '');
});

test('smart: 看图回答精准引用本轮送入视觉模型的原图', () => {
  const r1 = rec('m1', 'u1', '无底洞', '今天天气好冷啊');
  const r2 = rec('img1', 'u2', '蚊子', '[图片]', {
    images: [{ url: 'http://example.com/weather.jpg', ref: 'weather.jpg', sticker: false }],
  });
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '闽侯才8度，还带霜冻预警，出门记得多穿点',
    records: [r1, r2],
    current: r2,
    visionImageRecordIds: ['img1'],
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, 'img1');
  assert.equal(d.reason, 'smart-vision-photo');
});

test('smart: 中文单核心实词短句（多人群聊）精准引用不再被误杀', () => {
  const r1 = rec('m1', 'u1', '甲', '中午点的外卖还没送到');
  const r2 = rec('m2', 'u2', '无底洞', '智齿长得不好还是要拔牙');
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '拔牙这事躲不过，长歪了不拔早晚把旁边那颗顶坏',
    records: [r1, r2],
    current: r2,
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, 'm2');
  assert.equal(d.reason, 'smart-disambiguate');
});

test('smart-noise-skip 事故还原: 不跨 3 分钟断层错引别人旧消息，优先保护紧邻同发言人实质句', () => {
  const t0 = 1_700_000_000_000;
  const r1 = rec('987377803', '1923043992', '还记得', '@无底洞 铂金了', { at: t0 - 180_000 });
  const r2 = rec('987377804', '1923043992', '还记得', '唉', { at: t0 - 179_000 });
  const r3 = rec('987377805', '1923043992', '还记得', '实力', { at: t0 - 177_000 });
  const r4 = rec('987377806', '2711409279', '喷火龙', '@无底洞 牙不痛嘛', { at: t0 - 1_000 });
  const r5 = rec('987377807', '2711409279', '喷火龙', '[表情]', {
    at: t0,
    images: [{ url: 'http://example.com/e.gif', ref: 'e.gif', sticker: true }],
  });
  const d = decideQuoteTarget({
    mode: 'smart',
    replyText: '牙咋了，一边牙疼一边冲铂金是吧',
    records: [r1, r2, r3, r4, r5],
    current: r5,
    lockedUserId: '2711409279',
  });
  assert.equal(d.shouldQuote, true);
  assert.equal(d.quoteId, '987377806');
  assert.equal(d.reason, 'smart-noise-skip');
});
