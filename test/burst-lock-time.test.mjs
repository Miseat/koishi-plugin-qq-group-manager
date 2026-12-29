import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  DEFAULT_BURST_LOOKBACK_MS,
  DEFAULT_BURST_GAP_MS,
  DEFAULT_BURST_HALF_LIFE_MS,
  DEFAULT_BURST_MAX_SCAN,
  selectBurstTarget,
} = require('../lib/ai/topic-cache.js');
const {
  DEFAULT_BURST_LOCK_TTL_MS,
  DEFAULT_BURST_LOCK_IDLE_MS,
  BurstCoordinator,
} = require('../lib/ai/burst.js');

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

function createFakeClock(start = 100_000) {
  let fakeNow = start;
  let timerId = 1;
  const timers = new Map();
  return {
    now: () => fakeNow,
    advanceTime: (ms) => {
      fakeNow += ms;
    },
    setTimeoutFn: (fn, ms) => {
      const id = timerId++;
      timers.set(id, { fn, due: fakeNow + ms, ms });
      return id;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id);
    },
    fireDue: (ms) => {
      fakeNow += ms;
      const ready = [...timers.entries()]
        .filter(([, t]) => t.due <= fakeNow)
        .sort((a, b) => a[1].due - b[1].due);
      for (const [id, t] of ready) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        t.fn();
      }
    },
  };
}

test('黑盒默认常量与 Schema 不暴露内部时间参数', () => {
  assert.equal(DEFAULT_BURST_LOOKBACK_MS, 45_000);
  assert.equal(DEFAULT_BURST_GAP_MS, 15_000);
  assert.equal(DEFAULT_BURST_HALF_LIFE_MS, 15_000);
  assert.equal(DEFAULT_BURST_MAX_SCAN, 20);
  assert.equal(DEFAULT_BURST_LOCK_TTL_MS, 10_000);
  assert.equal(DEFAULT_BURST_LOCK_IDLE_MS, 6_000);

  const indexSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
  assert.equal(/aiBurstLock|aiBurstLookback|aiBurstGap|lockMaxDurationMs|lockIdleTimeoutMs/i.test(indexSrc), false);
});

test('selectBurstTarget: 断层隔离旧轮刷屏，精准锁定当前连续段发言人', () => {
  const now = 500_000;
  const records = [
    // 40s~30s 前 A 刷了 4 条旧消息
    rec('a1', 'uA', '老王', '昨天晚餐吃了火锅感觉特别香', now - 40_000),
    rec('a2', 'uA', '老王', '那个火锅店底料确实挺正宗', now - 37_000),
    rec('a3', 'uA', '老王', '下次大家聚餐可以一起去吃', now - 34_000),
    rec('a4', 'uA', '老王', '记得提前排队不然要等很久', now - 30_000),
    // 中间冷场 25s（超过 15s 断层阈值）
    // 最近 5s B 连发 2 条新消息
    rec('b1', 'uB', '小李', '新出的游戏剧情大家打完了吗', now - 5_000),
    rec('b2', 'uB', '小李', '第三章反转简直太离谱了', now - 1_000),
  ];

  const res = selectBurstTarget({
    records,
    triggerRecord: records[records.length - 1],
    topicId: 'misc',
    topicName: '杂聊',
    now,
  });

  assert.equal(res.lockedUserId, 'uB');
  assert.equal(res.lockedUserName, '小李');
  assert.equal(res.segmentCount, 2);
});

test('selectBurstTarget: 高密度热闹连续段（12条/间隔1.5s）不被误截断', () => {
  const now = 600_000;
  const records = [];
  for (let i = 0; i < 12; i += 1) {
    const uid = i % 3 === 0 ? 'u1' : 'u2';
    const name = uid === 'u1' ? '甲' : '乙';
    records.push(rec(`m${i}`, uid, name, `连续讨论第${i}条关于版本更新的内容`, now - (12 - i) * 1_500));
  }

  const res = selectBurstTarget({
    records,
    triggerRecord: records[records.length - 1],
    topicId: 'ephemeral:1',
    topicName: '版本更新',
    tagTopicOf: () => 'ephemeral:1',
    now,
  });

  assert.equal(res.segmentCount, 12);
  assert.equal(res.lockedUserId, 'u2');
});

test('selectBurstTarget: 同连续段内时间更近且紧凑连发的人优先于更早零散发言人', () => {
  const now = 700_000;
  const records = [
    rec('a1', 'uA', '甲', '这个副本机制真的挺难打', now - 22_000),
    rec('a2', 'uA', '甲', '这个副本机制需要配合走位', now - 12_000),
    // B 在最近 3s 内紧凑连发 2 条同主题消息
    rec('b1', 'uB', '乙', '这个副本机制我刚刚通关了', now - 3_000),
    rec('b2', 'uB', '乙', '这个副本机制其实只要躲红圈就行', now - 500),
  ];

  const res = selectBurstTarget({
    records,
    triggerRecord: records[records.length - 1],
    topicId: 'ephemeral:2',
    topicName: '副本机制',
    tagTopicOf: () => 'ephemeral:2',
    now,
  });

  assert.equal(res.lockedUserId, 'uB');
  assert.equal(res.lockedUserName, '乙');
});

test('BurstCoordinator: 被锁人静默超时后平滑改锁新人，并同步给 flush', () => {
  const clock = createFakeClock(200_000);
  const flushed = [];
  const coord = new BurstCoordinator({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  coord.start(
    {
      groupKey: 'g1',
      session: { id: 's1' },
      record: rec('1', 'uA', '甲', '版本更新讨论开始', clock.now()),
      decision: { fire: true, reason: 'hybrid' },
      traceId: 't1',
      lockedUserId: 'uA',
      lockedUserName: '甲',
      topicId: 'ephemeral:1',
      topicName: '版本更新',
      anchorTexts: ['版本更新讨论开始'],
    },
    { initialWaitMs: 5000, minWaitMs: 2000, decayFactor: 0.7, maxTotalWaitMs: 12000, maxBurstMessages: 5 },
    (p) => flushed.push(p),
  );

  // t=6.5s，A 已静默超过 6s，B 在同话题接话触发改锁
  clock.advanceTime(6_500);
  const r = coord.onIncoming('g1', {
    record: rec('2', 'uB', '乙', '版本更新我补充一点细节', clock.now()),
    session: { id: 's2' },
    recordTopicId: 'ephemeral:1',
    relock: () => ({
      lockedUserId: 'uB',
      lockedUserName: '乙',
      topicId: 'ephemeral:1',
      topicName: '版本更新',
      anchorTexts: ['版本更新我补充一点细节'],
    }),
  });

  assert.equal(r.action, 'extended');
  assert.equal(r.lockEvent, 'relocked');
  assert.equal(r.lockedUserId, 'uB');
  assert.equal(coord.peek('g1').lockedUserId, 'uB');

  // 静默后 flush，lockedUserId 应为改锁后的 uB
  clock.fireDue(4_000);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].lockedUserId, 'uB');
  assert.equal(flushed[0].lockedUserName, '乙');
});

test('BurstCoordinator: 静默超时且无新人接管时释放锁，路人不再续期', () => {
  const clock = createFakeClock(300_000);
  const flushed = [];
  const coord = new BurstCoordinator({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  coord.start(
    {
      groupKey: 'g1',
      session: { id: 's1' },
      record: rec('1', 'uA', '甲', '随便聊聊今天天气不错', clock.now()),
      decision: { fire: true, reason: 'hybrid' },
      traceId: 't1',
      lockedUserId: 'uA',
      lockedUserName: '甲',
      topicId: 'misc',
      topicName: '杂聊',
      anchorTexts: ['随便聊聊今天天气不错'],
    },
    { initialWaitMs: 8000, minWaitMs: 2000, decayFactor: 0.7, maxTotalWaitMs: 15000, maxBurstMessages: 5 },
    (p) => flushed.push(p),
  );

  // t=6.5s，路人发无关消息且 relock 返回 null（或原 uA）-> 触发 lock-idle-expired 并释锁
  clock.advanceTime(6_500);
  const r = coord.onIncoming('g1', {
    record: rec('2', 'uX', '路人', '晚点去取快递了', clock.now()),
    session: { id: 's2' },
    recordTopicId: 'misc',
    relock: () => ({ lockedUserId: 'uA', lockedUserName: '甲' }),
  });

  assert.equal(r.action, 'ignored');
  assert.equal(r.lockEvent, 'lock-idle-expired');
  assert.equal(r.lockedUserId, '');
  assert.equal(coord.peek('g1').lockedUserId, '');
});

test('BurstCoordinator: 即使被锁人一直说话，满硬 TTL 10s 也自动释锁，flush 为空锁定', () => {
  const clock = createFakeClock(400_000);
  const flushed = [];
  const coord = new BurstCoordinator({
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  coord.start(
    {
      groupKey: 'g1',
      session: { id: 's1' },
      record: rec('1', 'uA', '甲', '连发第1句', clock.now()),
      decision: { fire: true, reason: 'hybrid' },
      traceId: 't1',
      lockedUserId: 'uA',
      lockedUserName: '甲',
      topicId: 'misc',
      topicName: '杂聊',
      anchorTexts: ['连发第1句'],
    },
    {
      initialWaitMs: 5000,
      minWaitMs: 2000,
      decayFactor: 0.7,
      maxTotalWaitMs: 16000,
      maxBurstMessages: 8,
      lockMaxDurationMs: 10000,
      lockIdleTimeoutMs: 6000,
    },
    (p) => flushed.push(p),
  );

  // A 每 4s 说一句维持未静默，t=4s 与 t=8s 仍在 TTL 内
  clock.advanceTime(4_000);
  const r1 = coord.onIncoming('g1', { record: rec('2', 'uA', '甲', '连发第2句', clock.now()), session: { id: 's2' }, recordTopicId: 'misc' });
  assert.equal(r1.action, 'extended');
  assert.equal(r1.lockEvent, undefined);
  assert.equal(r1.lockedUserId, 'uA');

  clock.advanceTime(4_000);
  const r2 = coord.onIncoming('g1', { record: rec('3', 'uA', '甲', '连发第3句', clock.now()), session: { id: 's3' }, recordTopicId: 'misc' });
  assert.equal(r2.action, 'extended');
  assert.equal(r2.lockEvent, undefined);
  assert.equal(r2.lockedUserId, 'uA');

  // t=10.5s，已超过硬 TTL 10s，即使 A 刚在 2.5s 前说过话，也强制释锁且不续期
  clock.advanceTime(2_500);
  const r3 = coord.onIncoming('g1', { record: rec('4', 'uA', '甲', '连发第4句', clock.now()), session: { id: 's4' }, recordTopicId: 'misc' });
  assert.equal(r3.lockEvent, 'lock-ttl-expired');
  assert.equal(r3.lockedUserId, '');
  assert.equal(coord.peek('g1').lockedUserId, '');

  // flush 后确认传递空锁定信息
  clock.fireDue(6_000);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].lockedUserId, '');
  assert.equal(flushed[0].lockedUserName, '');
});
