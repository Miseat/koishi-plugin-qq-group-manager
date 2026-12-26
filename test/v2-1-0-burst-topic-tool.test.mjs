import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  EphemeralTopicCache,
  isTopicNoise,
  selectBurstTarget,
  shouldExtendBurst,
} = require('../lib/ai/topic-cache.js');
const { BurstCoordinator } = require('../lib/ai/burst.js');
const { selectContext } = require('../lib/ai/pools.js');
const { runToolLoop } = require('../lib/ai/tools/loop.js');
const { createSendMessageTool } = require('../lib/ai/tools/qq-actions.js');
const { AiEngine } = require('../lib/ai/engine.js');

function rec(id, userId, name, text, at, extra = {}) {
  return {
    id,
    userId,
    name,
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

test('EphemeralTopicCache: 旧池隔离、防噪、聚类、LRU淘汰、TTL过期、只读导出', () => {
  const cache = new EphemeralTopicCache({ maxSlots: 2, ttlMs: 10_000 });
  const t0 = 1_000_000;

  // 1) 命中长期记忆旧池的消息绝不进入短期缓存槽
  const oldPool = cache.ingest('g1', rec('m0', 'u1', '甲', '星野爱昨天演唱会好听', t0), t0, { matchedMemory: true });
  assert.equal(oldPool.slotId, null);
  assert.equal(cache.listSlots('g1', t0).length, 0);

  // 2) 噪声短词/纯表情不新开槽
  assert.equal(isTopicNoise(rec('n1', 'u1', '甲', '？？？', t0)), true);
  assert.equal(isTopicNoise(rec('n2', 'u1', '甲', '[表情] [图片]', t0)), true);
  assert.equal(isTopicNoise(rec('n3', 'u1', '甲', '哈哈哈', t0)), true);
  assert.equal(cache.ingest('g1', rec('n4', 'u1', '甲', '66', t0), t0).isNoise, true);
  assert.equal(cache.listSlots('g1', t0).length, 0);

  // 3) 同一新话题聚类到同一个槽
  const a1 = cache.ingest('g1', rec('a1', 'u1', '甲', '原神新版本卡池什么时候开啊', t0), t0);
  const a2 = cache.ingest('g1', rec('a2', 'u2', '乙', '听说原神新版本卡池明天更新', t0 + 1000), t0 + 1000);
  const a3 = cache.ingest('g1', rec('a3', 'u1', '甲', '新版本卡池我准备抽两命', t0 + 2000), t0 + 2000);
  assert.equal(a1.created, true);
  assert.equal(a2.slotId, a1.slotId);
  assert.equal(a3.slotId, a1.slotId);

  // 4) 开第 2 个槽不挤掉第 1 个，开第 3 个槽按 LRU 淘汰最冷的（第 2 个，因第 1 个更晚刷新过）
  const b1 = cache.ingest('g1', rec('b1', 'u3', '丙', '晚上去学校食堂吃麻辣烫吗', t0 + 500), t0 + 500);
  assert.equal(cache.listSlots('g1', t0 + 2500).length, 2);
  const c1 = cache.ingest('g1', rec('c1', 'u4', '丁', '下周操作系统实验报告ddl了', t0 + 3000), t0 + 3000);
  const slotsAfterLru = cache.listSlots('g1', t0 + 3000);
  assert.equal(slotsAfterLru.length, 2);
  assert.ok(slotsAfterLru.some((s) => s.id === a1.slotId));
  assert.ok(slotsAfterLru.some((s) => s.id === c1.slotId));
  assert.ok(!slotsAfterLru.some((s) => s.id === b1.slotId));

  // 5) 只读导出达到热度的簇，不删除槽内消息且不重复导出
  const clusters = cache.exportReadyClusters('g1', t0 + 3100, { minMessages: 3 });
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].slotId, a1.slotId);
  assert.equal(clusters[0].records.length, 3);
  assert.equal(cache.listSlots('g1', t0 + 3100)[0].count, 3);
  assert.equal(cache.exportReadyClusters('g1', t0 + 3200, { minMessages: 3 }).length, 0);

  // 6) selectContext 结合 ephemeralMatcher 聚合新话题（pools.counts 仍为 4 维）
  const rA1 = rec('a1', 'u1', '甲', '原神新版本卡池什么时候开啊', t0);
  const rA2 = rec('a2', 'u2', '乙', '听说原神新版本卡池明天更新', t0 + 1000);
  const rC1 = rec('c1', 'u4', '丁', '下周操作系统实验报告ddl了', t0 + 3000);
  const ctx = selectContext(
    [rA1, rA2, rC1],
    [],
    rA2,
    t0 + 3500,
    { ephemeralMatcher: (r) => cache.matchSlot('g1', r, t0 + 3500) },
  );
  assert.equal(ctx.counts.length, 4);
  assert.equal(ctx.current.topicId, a1.slotId);

  // 7) TTL 过期自动回收（构造函数最小 TTL 为 60s）
  assert.equal(cache.listSlots('g1', t0 + 70_000).length, 0);
});

test('selectBurstTarget & shouldExtendBurst: 目标锁定、双人对聊续期、无关路人隔离', () => {
  const t0 = 500_000;
  const r1 = rec('1', 'u1', '小王', '今天游戏版本更新太离谱了', t0 - 15_000);
  const r2 = rec('2', 'u2', '小李', '确实版本更新数值崩了', t0 - 10_000, { quote: { id: '1', userId: 'u1', name: '小王', text: r1.text, images: [] } });
  const r3 = rec('3', 'u1', '小王', '而且这新活动奖励也太抠门', t0 - 4_000);
  const r4 = rec('4', 'u9', '路人', '晚饭吃什么好呢', t0 - 1_000);

  const target = selectBurstTarget({
    records: [r1, r2, r3, r4],
    triggerRecord: r3,
    topicId: 'ephemeral:1',
    topicName: '游戏版本更新',
    tagTopicOf: (r) => (r.userId === 'u9' ? 'misc' : 'ephemeral:1'),
    now: t0,
  });
  assert.equal(target.lockedUserId, 'u1');

  // 锁定用户本人 -> 续期
  assert.equal(shouldExtendBurst({
    record: rec('5', 'u1', '小王', '哎我真服了', t0 + 1000),
    lockedUserId: target.lockedUserId,
    topicId: target.topicId,
    recordTopicId: 'misc',
    anchorTexts: target.anchorTexts,
  }).extend, true);

  // 双人对聊：引用锁定用户 -> 续期
  assert.equal(shouldExtendBurst({
    record: rec('6', 'u2', '小李', '别急再看看', t0 + 1200, { quote: { id: '3', userId: 'u1', name: '小王', text: r3.text, images: [] } }),
    lockedUserId: target.lockedUserId,
    topicId: target.topicId,
    recordTopicId: 'misc',
    anchorTexts: target.anchorTexts,
  }).extend, true);

  // 同话题 -> 续期
  assert.equal(shouldExtendBurst({
    record: rec('7', 'u3', '小张', '这次版本更新我也觉得不行', t0 + 1300),
    lockedUserId: target.lockedUserId,
    topicId: target.topicId,
    recordTopicId: 'ephemeral:1',
    anchorTexts: target.anchorTexts,
  }).extend, true);

  // 无关路人 -> 不打断
  assert.equal(shouldExtendBurst({
    record: rec('8', 'u9', '路人', '明天早八不想去上课了', t0 + 1400),
    lockedUserId: target.lockedUserId,
    topicId: target.topicId,
    recordTopicId: 'misc',
    anchorTexts: target.anchorTexts,
  }).extend, false);
});

test('BurstCoordinator: 平滑衰减(5000->3500->2450->2000)、硬上限(5条/12s)与 @ 取消', () => {
  let fakeNow = 10_000;
  let timerId = 1;
  const timers = new Map();
  const flushed = [];

  const coord = new BurstCoordinator({
    now: () => fakeNow,
    setTimeoutFn: (fn, ms) => {
      const id = timerId++;
      timers.set(id, { fn, due: fakeNow + ms, ms });
      return id;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id);
    },
  });

  const advance = (ms) => {
    fakeNow += ms;
    const ready = [...timers.entries()].filter(([, t]) => t.due <= fakeNow).sort((a, b) => a[1].due - b[1].due);
    for (const [id, t] of ready) {
      if (!timers.has(id)) continue;
      timers.delete(id);
      t.fn();
    }
  };

  coord.start(
    {
      groupKey: 'g1',
      session: { id: 's1' },
      record: rec('1', 'u1', '小王', '第一句消息', fakeNow),
      decision: { fire: true, reason: 'hybrid' },
      traceId: 't1',
      lockedUserId: 'u1',
      lockedUserName: '小王',
      topicId: 'ephemeral:1',
      topicName: '测试话题',
      anchorTexts: ['第一句消息'],
    },
    { initialWaitMs: 5000, minWaitMs: 2000, decayFactor: 0.7, maxTotalWaitMs: 12000, maxBurstMessages: 5 },
    (p) => flushed.push(p),
  );

  // 第 1 次打断（仅隔 0.5s 连敲，但平滑衰减到 3500ms 而非塌缩到 500ms）
  fakeNow += 500;
  const e1 = coord.onIncoming('g1', { record: rec('2', 'u1', '小王', '第二句消息', fakeNow), session: { id: 's2' }, recordTopicId: 'ephemeral:1' });
  assert.equal(e1.action, 'extended');
  assert.equal(e1.nextWaitMs, 3500);

  // 第 2 次打断 -> 2450ms
  fakeNow += 500;
  const e2 = coord.onIncoming('g1', { record: rec('3', 'u1', '小王', '第三句消息', fakeNow), session: { id: 's3' }, recordTopicId: 'ephemeral:1' });
  assert.equal(e2.nextWaitMs, 2450);

  // 第 3 次打断 -> 下限 2000ms
  fakeNow += 500;
  const e3 = coord.onIncoming('g1', { record: rec('4', 'u1', '小王', '第四句消息', fakeNow), session: { id: 's4' }, recordTopicId: 'ephemeral:1' });
  assert.equal(e3.nextWaitMs, 2000);

  // 路人不打断
  const ig = coord.onIncoming('g1', { record: rec('x', 'u9', '路人', '今晚吃啥面', fakeNow), session: { id: 'sx' }, recordTopicId: 'misc' });
  assert.equal(ig.action, 'ignored');

  // 静默 2000ms 后触发 flush
  advance(2000);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].flushReason, 'quiet');
  assert.equal(flushed[0].burstCount, 3);
  assert.equal(flushed[0].record.id, '4');

  // 验证 5 条硬上限立即 flush
  coord.start(
    {
      groupKey: 'g2',
      session: { id: 's1' },
      record: rec('1', 'u1', '小王', '连发0', fakeNow),
      decision: { fire: true, reason: 'hybrid' },
      traceId: 't2',
      lockedUserId: 'u1',
      lockedUserName: '小王',
      topicId: 'misc',
      topicName: '杂聊',
      anchorTexts: ['连发0'],
    },
    { initialWaitMs: 5000, minWaitMs: 2000, decayFactor: 0.7, maxTotalWaitMs: 12000, maxBurstMessages: 3 },
    (p) => flushed.push(p),
  );
  coord.onIncoming('g2', { record: rec('2', 'u1', '小王', '连发1', fakeNow), session: { id: 's2' }, recordTopicId: 'misc' });
  coord.onIncoming('g2', { record: rec('3', 'u1', '小王', '连发2', fakeNow), session: { id: 's3' }, recordTopicId: 'misc' });
  const hitCap = coord.onIncoming('g2', { record: rec('4', 'u1', '小王', '连发3', fakeNow), session: { id: 's4' }, recordTopicId: 'misc' });
  assert.equal(hitCap.action, 'flushed');
  assert.equal(hitCap.reason, 'max-messages');
  assert.equal(flushed[1].flushReason, 'max-messages');

  // 验证取消后不再 flush
  coord.start(
    {
      groupKey: 'g3',
      session: { id: 's1' },
      record: rec('1', 'u1', '小王', '取消测试', fakeNow),
      decision: { fire: true, reason: 'hybrid' },
      traceId: 't3',
      lockedUserId: 'u1',
      lockedUserName: '小王',
      topicId: 'misc',
      topicName: '杂聊',
      anchorTexts: ['取消测试'],
    },
    { initialWaitMs: 5000, minWaitMs: 2000, decayFactor: 0.7, maxTotalWaitMs: 12000, maxBurstMessages: 5 },
    (p) => flushed.push(p),
  );
  const cancelled = coord.cancel('g3', 'mention-override');
  assert.equal(cancelled.cancelled, true);
  advance(20_000);
  assert.equal(flushed.length, 2);
});

test('runToolLoop 终结型工具：纯 send_message 单轮收口，失败或混调则继续回喂', async () => {
  const sent = [];
  const sendHandle = createSendMessageTool({
    allowAtAll: false,
    pauseMs: 0,
    preferToolMode: true,
    deliver: async ({ text, quoteId }) => {
      if (text.includes('BLOCK')) return { ok: false, error: 'blocked' };
      sent.push({ text, quoteId });
      return { ok: true, sentText: text };
    },
  });
  assert.equal(sendHandle.tool.terminal, true);

  // 1) 纯 send_message（同轮连发 2 条）-> 只调 1 次模型
  let llmCalls = 0;
  const res1 = await runToolLoop(async () => {
    llmCalls += 1;
    return {
      ok: true,
      text: '',
      toolCalls: [
        { id: 'c1', name: 'send_message', arguments: JSON.stringify({ text: '第一句' }) },
        { id: 'c2', name: 'send_message', arguments: JSON.stringify({ text: '第二句' }) },
      ],
    };
  }, { system: 's', user: 'u', tools: [sendHandle.tool], maxRounds: 3 });
  assert.equal(res1.ok, true);
  assert.equal(res1.terminatedByTool, true);
  assert.equal(llmCalls, 1);
  assert.equal(sent.length, 2);

  // 2) send_message 返回 ok:false -> 不提前终结，回喂给第 2 轮纠偏
  let llmCalls2 = 0;
  const res2 = await runToolLoop(async () => {
    llmCalls2 += 1;
    if (llmCalls2 === 1) {
      return {
        ok: true,
        text: '',
        toolCalls: [{ id: 'c3', name: 'send_message', arguments: JSON.stringify({ text: 'BLOCK这条' }) }],
      };
    }
    return {
      ok: true,
      text: '',
      toolCalls: [{ id: 'c4', name: 'send_message', arguments: JSON.stringify({ text: '纠偏后的消息' }) }],
    };
  }, { system: 's', user: 'u', tools: [sendHandle.tool], maxRounds: 3 });
  assert.equal(res2.ok, true);
  assert.equal(res2.terminatedByTool, true);
  assert.equal(llmCalls2, 2);
  assert.equal(sent[2].text, '纠偏后的消息');

  // 3) 混调非终结工具 -> 不提前终结
  const readTool = {
    name: 'read_info',
    description: 'read',
    parameters: { type: 'object', properties: {} },
    execute: async () => JSON.stringify({ ok: true, data: 'ok' }),
  };
  let llmCalls3 = 0;
  const res3 = await runToolLoop(async () => {
    llmCalls3 += 1;
    if (llmCalls3 === 1) {
      return {
        ok: true,
        text: '',
        toolCalls: [
          { id: 'c5', name: 'read_info', arguments: '{}' },
          { id: 'c6', name: 'send_message', arguments: JSON.stringify({ text: '先说一句' }) },
        ],
      };
    }
    return { ok: true, text: '<pass/>', toolCalls: [] };
  }, { system: 's', user: 'u', tools: [readTool, sendHandle.tool], maxRounds: 3 });
  assert.equal(res3.ok, true);
  assert.equal(res3.terminatedByTool, undefined);
  assert.equal(llmCalls3, 2);
});

test('AiEngine 集成：主动攒批收齐多句 -> 终结型 send_message 0 额外往返 + 无拟人延迟 + 被 @ 打断合并', async () => {
  const replies = [];
  const events = [];
  const afterReplies = [];
  let llmCalls = 0;
  let lastPromptUser = '';

  const host = {
    config: {
      enableAiReply: true,
      aiReplyMode: 'threshold',
      aiMessageThreshold: 1,
      aiMinReplyIntervalSeconds: 0,
      aiBurstEnabled: true,
      aiBurstInitialWaitMs: 1000,
      aiBurstMinWaitMs: 500,
      aiBurstDecayFactor: 0.7,
      aiBurstMaxTotalWaitMs: 3000,
      aiBurstMaxMessages: 5,
      aiPreferSendMessageTool: true,
      persistAiState: false,
      enableMemory: false,
      aiWebSearchEnabled: false,
      aiAgenticMemoryEnabled: false,
      aiContextWindow: 20,
      aiMaxReplyChars: 120,
    },
    logger: { info() {}, warn() {}, debug() {} },
    events: { emit: (name, payload) => events.push({ name, payload }) },
    getOneBotApi: () => null,
    toGroupId: () => 1103369527,
    extractImages: () => [],
    resolveImage: async () => '',
    readMemoryFile: async () => '',
    sendReply: async (_s, text, opts) => replies.push({ text, opts }),
  };

  const provider = {
    async chat(req) {
      llmCalls += 1;
      lastPromptUser = String(req.user || '');
      return {
        ok: true,
        text: '残留文本不应重复发送',
        toolCalls: [
          { id: 's1', name: 'send_message', arguments: JSON.stringify({ text: '确实太离谱了' }) },
          { id: 's2', name: 'send_message', arguments: JSON.stringify({ text: '我也觉得这波策划没脑子' }) },
        ],
      };
    },
  };

  const engine = new AiEngine(host, { provider });
  engine.hooks.registerAfterReply(async (ctx) => afterReplies.push(ctx.text));

  const mkSession = (id, userId, content, elements) => ({
    platform: 'onebot',
    guildId: '1103369527',
    userId,
    messageId: id,
    content,
    elements: elements || [{ type: 'text', attrs: { content } }],
    author: { name: '测试员', roles: [] },
    bot: { selfId: '999999' },
    timestamp: Date.now(),
  });

  try {
    // 触发主动攒批
    await engine.handle(mkSession('m1', 'u1', '这游戏新版本数值也太离谱了'));
    assert.equal(llmCalls, 0);
    assert.equal(engine.burstCoordinator.has('onebot:1103369527'), true);

    // 紧接着补发第二句（等待窗平滑衰减为 700ms）
    await engine.handle(mkSession('m2', 'u1', '策划到底有没有测试过新版本数值'));
    assert.equal(llmCalls, 0);

    // 等待衰减静默期收口（700ms + 留余量）
    await new Promise((r) => setTimeout(r, 950));
    assert.equal(llmCalls, 1, '终结型 send_message 应只调用 1 次模型');
    assert.equal(replies.length, 2, '应直接通过 send_message 连发 2 条且不复读残留正文');
    assert.equal(replies[0].opts, undefined, '直接插话不应强制带 quoteId');
    assert.ok(lastPromptUser.includes('策划到底有没有测试过新版本数值'), '应包含攒批收齐的第 2 句');
    assert.ok(lastPromptUser.includes('攒批语境'));
    assert.equal(afterReplies.length, 1, '应触发 afterReply 钩子');
    const sentEvents = events.filter((e) => e.name === 'ai.reply.sent');
    assert.equal(sentEvents.length, 2);
    assert.equal(sentEvents[0].payload.humanDelayMs, 0);
    assert.equal(sentEvents[0].payload.viaTool, true);

    // 验证等待期间被 @ 立即打断合并由 @ 接管不双回
    await engine.handle(mkSession('m3', 'u1', '明天早八又要起不来了'));
    assert.equal(engine.burstCoordinator.has('onebot:1103369527'), true);
    await engine.handle(mkSession(
      'm4',
      'u2',
      '<at id="999999"/> 你怎么看',
      [{ type: 'at', attrs: { id: '999999' } }, { type: 'text', attrs: { content: ' 你怎么看' } }],
    ));
    assert.equal(engine.burstCoordinator.has('onebot:1103369527'), false);
    assert.equal(llmCalls, 2);
    await new Promise((r) => setTimeout(r, 1150));
    assert.equal(llmCalls, 2, '被 @ 取消的攒批不应再次触发 LLM');
  } finally {
    engine.dispose();
  }
});
