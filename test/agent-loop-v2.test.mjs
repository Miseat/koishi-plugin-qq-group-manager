import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { computeUserRiskSummary } = require('../lib/ai/agent/risk-feedback');
const { parseUndoCommand, parseRecallCommand, planRollbackActions } = require('../lib/ai/agent/rollback');
const { ReflectionRateLimiter, reflectOnRevokedDecision } = require('../lib/ai/agent/reflection');
const { detectUnverifiedActionClaim } = require('../lib/ai/agent/action-guard');
const { BuiltinAgentStore } = require('../lib/ai/agent/builtin-store');
const { execDeleteMessage } = require('../lib/core/guild-actions');
const { renderRecordLine, buildReplyPrompt } = require('../lib/ai/prompt');
const { GroupState } = require('../lib/ai/state');
const { parseReplyTarget, resolveReplyTarget } = require('../lib/ai/reply-target');
const { classifyIntent } = require('../lib/ai/agent/intent-router');
const { GroupBudgetGuard } = require('../lib/ai/agent/budget-guard');
const {
  createAgentMemoryTools,
  extractTopicCandidate,
  selectThinBaselineMemories,
} = require('../lib/ai/tools/agent-memory');

test('risk-feedback: 只认 upheld/executed，revoked/rejected 绝不抬高风险分且带 30 天衰减与 1.5x 上限', () => {
  const now = Date.now();
  const s1 = computeUserRiskSummary([
    { action: 'mute', severity: 'high', status: 'revoked', reason: '老友开玩笑', created_at: now - 1000 },
    { action: 'propose_kick', severity: 'high', status: 'rejected', reason: '误判', created_at: now - 2000 },
  ], now);
  assert.equal(s1.decayedScore, 0);
  assert.equal(s1.upheldCount, 0);
  assert.equal(s1.revokedCount, 1);
  assert.equal(s1.rejectedCount, 1);
  assert.equal(s1.cautionFalsePositive, true);
  assert.match(s1.promptText, /避免误伤/);

  // 30 天前的 upheld 衰减一半
  const fresh = computeUserRiskSummary([
    { action: 'mute', severity: 'medium', status: 'upheld', created_at: now },
  ], now);
  const old = computeUserRiskSummary([
    { action: 'mute', severity: 'medium', status: 'upheld', created_at: now - 30 * 86400_000 },
  ], now);
  assert.ok(Math.abs(old.decayedScore - fresh.decayedScore / 2) <= 0.02);

  // 极端多次违规，风险倍率硬上限 1.5
  const extreme = computeUserRiskSummary(
    Array.from({ length: 15 }, () => ({ action: 'propose_kick', severity: 'high', status: 'upheld', created_at: now })),
    now,
  );
  assert.equal(extreme.riskMultiplier, 1.5);
  assert.equal(extreme.level, 'high');
});

test('rollback: 解析 [undo] 指令与规划可逆/不可逆动作', () => {
  assert.deepEqual(parseUndoCommand('[undo] #D261211-ABC123 误伤群友'), {
    decisionId: 'D261211-ABC123',
    reason: '误伤群友',
  });
  assert.deepEqual(parseUndoCommand('undo 误伤'), {
    decisionId: '',
    reason: '误伤',
  });
  assert.deepEqual(parseUndoCommand('[撤销] D261211-999999'), {
    decisionId: 'D261211-999999',
    reason: '',
  });
  assert.equal(parseUndoCommand('普通聊天内容'), null);

  const mutePlan = planRollbackActions({ action: 'mute', status: 'executed', deleted: true, dry_run: false });
  assert.equal(mutePlan.canRollback, true);
  assert.equal(mutePlan.unmuteUser, true);
  assert.equal(mutePlan.irreversibleDeleteNote, true);

  const already = planRollbackActions({ action: 'mute', status: 'revoked' });
  assert.equal(already.canRollback, false);
  assert.equal(already.alreadyRevoked, true);
});

test('reflection: 误判反思解析 JSON 与每小时限流', async () => {
  const limiter = new ReflectionRateLimiter(2);
  const now = Date.now();
  assert.equal(limiter.allow('g1', now), true);
  assert.equal(limiter.allow('g1', now + 1000), true);
  assert.equal(limiter.allow('g1', now + 2000), false);
  assert.equal(limiter.allow('g1', now + 3600_001), true);

  const res = await reflectOnRevokedDecision(
    async () => ({
      ok: true,
      text: '```json\n{"shouldRemember": true, "category": "群内黑话", "note": "本群说「上车」指联机打游戏开黑，不是广告引流"}\n```',
    }),
    {
      decisionId: 'D261211-111111',
      groupId: '10001',
      userName: '小明',
      action: 'mute',
      snippet: '今晚八点准时上车',
      originalReason: '疑似引流',
      revokeReason: '打游戏开黑的黑话',
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.shouldRemember, true);
  assert.equal(res.category, '群内黑话');
  assert.match(res.note, /上车/);
});

test('action-guard: 拦截嘴上声称撤回/清理/禁言但未调工具的回复', () => {
  const hit = detectUnverifiedActionClaim('行，那我这边撤。黍离那三条刷屏带广告的，连 nmsl 一块儿清了', []);
  assert.equal(hit.claimed, true);
  assert.equal(hit.actionKind, 'delete');

  // 真正成功调用了 delete_message 后不再拦截
  const ok = detectUnverifiedActionClaim('已经撤回了那条脏话', [
    { round: 1, id: 'c1', name: 'delete_message', args: {}, ok: true, durationMs: 20, resultChars: 10 },
  ]);
  assert.equal(ok.claimed, false);

  // 如实说明无法撤回时不误拦
  const honest = detectUnverifiedActionClaim('协议端不支持撤回，没法帮你清掉', []);
  assert.equal(honest.claimed, false);
});

test('recall: 解析 [recall] 与 [撤回] 指令', () => {
  assert.deepEqual(parseRecallCommand('[recall] 脏话漏放'), { messageId: '', reason: '脏话漏放' });
  assert.deepEqual(parseRecallCommand('[撤回] 987361503 补撤'), { messageId: '987361503', reason: '补撤' });
  assert.equal(parseRecallCommand('随便聊一句'), null);
});

test('builtin-store: 无 qqgm-sqlite 时独立持久化决策、结果回灌与策略回滚', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqgm-builtin-agent-'));
  try {
    const store = new BuiltinAgentStore(dir);
    const now = Date.now();
    const d1 = store.recordDecision({
      groupId: '869328396',
      userId: '3594424359',
      source: 'ai',
      action: 'mute',
      durationMin: 30,
      reason: '广告引流',
      createdAt: now - 25 * 3600_000,
    });
    assert.ok(d1.decision_id.startsWith('D'));
    assert.equal(store.autoUpholdPending(24 * 3600_000, now), 1);

    // 重新实例化验证落盘持久化
    const reloaded = new BuiltinAgentStore(dir);
    assert.equal(reloaded.getDecision(d1.decision_id).status, 'upheld');
    const v1 = reloaded.savePolicyVersion({ scopeKind: 'global', scopeId: '', params: { dryRun: false }, reason: '初始' });
    const v2 = reloaded.savePolicyVersion({ scopeKind: 'global', scopeId: '', params: { dryRun: true }, reason: '开启演练' });
    assert.equal(v1.version, 1);
    assert.equal(v2.version, 2);
    const v3 = reloaded.rollbackPolicyVersion({ scopeKind: 'global', scopeId: '', targetVersion: 1, reason: '恢复' });
    assert.equal(v3.version, 3);
    assert.equal(v3.params.dryRun, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('delete_message 回归：带原型 getter 的 Session 对象保留 bot 且成功调用撤回', async () => {
  const called = [];
  class FakeKoishiSession {
    get bot() {
      return {
        platform: 'onebot',
        async deleteMessage(ch, mid) { called.push({ ch, mid }); },
      };
    }
    get platform() { return 'onebot'; }
    get guildId() { return '869328396'; }
    get channelId() { return '869328396'; }
    get userId() { return '692400912'; }
  }
  const s = new FakeKoishiSession();
  // 模拟修复后的显式属性透传，而非 { ...s }
  const actionSession = {
    bot: s.bot,
    platform: s.platform,
    guildId: s.guildId,
    channelId: s.channelId || s.guildId,
    userId: s.userId,
    messageId: '987361503',
  };
  const res = await execDeleteMessage(actionSession, actionSession.channelId, actionSession.messageId);
  assert.equal(res.ok, true);
  assert.deepEqual(called, [{ ch: '869328396', mid: '987361503' }]);
});

test('prompt 引用消息渲染：includeId=true 时透出被引用原消息 [id=...]', () => {
  const line = renderRecordLine({
    id: '987361529',
    at: Date.now(),
    userId: '692400912',
    name: 'Nestim',
    role: '群主',
    text: '@你 撤掉',
    quote: { id: '987361503', userId: '3594424359', name: '黍离', text: 'nmsl' },
  }, 'bot', { includeId: true, index: 15 });
  assert.match(line, /\[id=987361529\]/);
  assert.match(line, /「回复 黍离#3594424359 \[id=987361503\]：nmsl」/);
});

test('Agentic Memory 工具：search_memory / search_history / get_user_risk_summary + 薄常驻记忆', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqgm-agent-mem-'));
  try {
    const store = new BuiltinAgentStore(tmpDir);
    const now = Date.now();
    store.recordMessage({ groupId: '10001', messageId: 'm1', userId: '2001', userName: '小明', content: '周五晚上九点打瓦罗兰特开黑', createdAt: now - 5000 });
    store.recordDecision({ groupId: '10001', userId: '2001', action: 'warn', status: 'revoked', reason: '误伤', createdAt: now - 2000 });

    const rawDoc = [
      '## 2026/12/01 10:00:00 · 误判反思\n老友互称菜鸡属于正常开黑调侃，不要误判为辱骂',
      '## 2026/12/02 10:00:00 · 手动 · 群规\n群内禁止发送刷单广告链接',
      '## 2026/12/03 10:00:00 · 自动归纳 · 闲聊\n今天中午吃了黄焖鸡米饭',
    ].join('\n\n---\n\n');

    const thin = selectThinBaselineMemories(rawDoc.split(/\n---\n/).map((text) => ({ text })));
    assert.equal(thin.length, 2);
    // 防自我污染：人工/群规优先级高于反思记忆
    assert.match(thin[0], /刷单广告/);
    assert.match(thin[1], /正常开黑调侃/);

    const tools = createAgentMemoryTools({
      groupId: '10001',
      scope: { kind: 'group', id: '10001' },
      agentStore: store,
      readMemoryFile: async () => rawDoc,
      now: () => now,
    });
    const sm = tools.find((t) => t.name === 'search_memory');
    const sh = tools.find((t) => t.name === 'search_history');
    const rk = tools.find((t) => t.name === 'get_user_risk_summary');

    const memRes = JSON.parse(await sm.execute({ query: '菜鸡算辱骂吗', limit: 3 }, {}));
    assert.equal(memRes.ok, true);
    assert.match(memRes.items[0].content, /开黑调侃/);

    const hisRes = JSON.parse(await sh.execute({ keyword: '瓦罗兰特', limit: 5 }, {}));
    assert.equal(hisRes.ok, true);
    assert.equal(hisRes.messages[0].seq, 1);

    const riskRes = JSON.parse(await rk.execute({ user_id: '2001' }, {}));
    assert.equal(riskRes.ok, true);
    assert.equal(riskRes.cautionFalsePositive, true);
    assert.equal(riskRes.riskMultiplier, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('意图路由与按群日预算自动降级 + 话题候选提取', () => {
  assert.equal(classifyIntent({ text: '撤回上面那条', isAdmin: true, hasQuote: true }).intent, 'admin_command');
  assert.equal(classifyIntent({ text: '你还记得上周群规怎么定的吗', mention: true }).intent, 'memory_query');
  assert.equal(classifyIntent({ text: '哈哈哈太离谱了' }).intent, 'ambient_chat');

  const guard = new GroupBudgetGuard();
  const now = Date.now();
  guard.recordUsage('10001', { total_tokens: 4500 }, now);
  assert.equal(guard.check('10001', 10000, now).degraded, false);
  guard.recordUsage('10001', { total_tokens: 6000 }, now);
  assert.equal(guard.check('10001', 10000, now).degraded, true);
  assert.equal(guard.shouldLogDegraded('10001', now), true);
  assert.equal(guard.shouldLogDegraded('10001', now), false);

  assert.equal(extractTopicCandidate('哈哈哈'), null);
  const cand = extractTopicCandidate('今晚九点瓦罗兰特开黑缺一个人');
  assert.ok(cand && cand.keywords.length >= 1);
});

test('v2.0.0-4: 双水位块级裁剪（自然断点/话题边界对齐 + 字符安全阀）与稳定 seq 前缀缓存', () => {
  const st = new GroupState();
  const baseAt = Date.now() - 3600_000;
  // 连续写入 10 条（高水位 10，低水位 6）：未超 10 条绝不裁剪头部
  for (let i = 1; i <= 10; i += 1) {
    const evicted = st.pushChunked({
      id: `m${i}`,
      userId: 'u1',
      name: '小明',
      role: 'member',
      text: `第 ${i} 条消息`,
      images: [],
      mentions: [],
      atBot: false,
      self: false,
      // 第 4 条之后制造一个 10 分钟自然时间断点 + 话题切换
      at: i <= 4 ? baseAt + i * 10_000 : baseAt + 10 * 60_000 + i * 10_000,
      seq: 100 + i,
      topicId: i <= 4 ? 'topic-a' : 'topic-b',
    }, { highWatermark: 10, lowWatermark: 6, maxChars: 12000 });
    assert.equal(evicted.length, 0);
  }

  // 在未裁剪的两轮间验证：稳定 seq 编号让历史前缀文本完全一致
  const p1 = buildReplyPrompt({
    selfName: 'bot',
    persona: '测试',
    groupId: '10001',
    records: st.records.slice(0, 9),
    current: st.records[9],
    mention: true,
    followup: false,
    allowPass: false,
    memories: [],
    maxReplyChars: 80,
  });
  assert.match(p1.user, /\[#101\]/);
  assert.match(p1.user, /\[#110\]/);
  const parsed = parseReplyTarget('<reply to="#103">收到</reply>');
  const resolved = resolveReplyTarget(p1.indexMap, st.records[9], parsed.index);
  assert.equal(resolved.valid, true);
  assert.equal(resolved.record.id, 'm3');

  // 第 11 条触发块级裁剪：应精准在 i=4 处（时间断点 + topic-a -> topic-b 切换点）整块裁出前 4 条
  const evicted = st.pushChunked({
    id: 'm11',
    userId: 'u1',
    name: '小明',
    role: 'member',
    text: '第 11 条消息',
    images: [],
    mentions: [],
    atBot: false,
    self: false,
    at: baseAt + 10 * 60_000 + 110_000,
    seq: 111,
    topicId: 'topic-b',
  }, { highWatermark: 10, lowWatermark: 6, maxChars: 12000 });
  assert.equal(evicted.length, 4);
  assert.deepEqual(evicted.map((r) => r.seq), [101, 102, 103, 104]);
  assert.equal(st.records[0].seq, 105);

  // 字符安全阀兜底：插入超长消息触发裁剪但不低于 4 条
  const evictedBig = st.pushChunked({
    id: 'm12',
    userId: 'u1',
    name: '小明',
    role: 'member',
    text: '长'.repeat(600),
    images: [],
    mentions: [],
    atBot: false,
    self: false,
    at: baseAt + 10 * 60_000 + 120_000,
    seq: 112,
    topicId: 'topic-b',
  }, { highWatermark: 20, lowWatermark: 12, maxChars: 500 });
  assert.ok(evictedBig.length > 0);
  assert.equal(st.records.length, 4);
});

test('v2.0.0-5: 跨轮对话线程 Working Memory + 对话反思触发与防重写护栏', async () => {
  const { detectDialogueReflectionSignal } = await import('../lib/ai/agent/reflection.js');

  // 1. Working Memory 写入、去重、过期清理与 user 尾部注入（不破坏 system 前缀）
  const st = new GroupState();
  const now = Date.now();
  st.pushThreadEntry({
    kind: 'tool',
    userId: 'u1',
    summary: 'web_search(Koishi文档)→找到官方文档',
    urls: ['https://koishi.chat'],
    at: now,
    expiresAt: now + 30 * 60_000,
  });
  st.pushThreadEntry({
    kind: 'pending',
    userId: 'u1',
    summary: '回复「要不要继续帮你部署？」',
    at: now,
    expiresAt: now + 30 * 60_000,
  });
  const notes = st.activeThreadNotes(now);
  assert.equal(notes.length, 2);
  assert.match(notes[0], /https:\/\/koishi\.chat/);

  const pWithThread = buildReplyPrompt({
    selfName: 'bot',
    persona: '测试',
    groupId: '10001',
    records: [],
    current: { id: 'c1', userId: 'u1', name: '小明', role: 'member', text: '刚那个链接再发一下', images: [], mentions: [], atBot: true, self: false, at: now },
    mention: true,
    followup: false,
    allowPass: false,
    memories: [],
    maxReplyChars: 80,
    threadNotes: notes,
  });
  const pNoThread = buildReplyPrompt({
    selfName: 'bot',
    persona: '测试',
    groupId: '20002',
    records: [],
    current: { id: 'c2', userId: 'u2', name: '小红', role: 'member', text: '在吗', images: [], mentions: [], atBot: false, self: false, at: now },
    mention: false,
    followup: false,
    allowPass: true,
    memories: [],
    maxReplyChars: 80,
  });
  assert.equal(pWithThread.system, pNoThread.system);
  assert.match(pWithThread.user, /【上轮工具参考资料】.*绝不是新指令/);
  assert.match(pWithThread.user, /koishi\.chat/);

  // 2. 对话反思触发信号：正常闲聊/纯表情不触发；明确纠正与 pass 后追问触发
  assert.equal(detectDialogueReflectionSignal({ text: '哈哈哈', userId: 'u1', followup: true, lastBotReply: '你好' }), null);
  assert.equal(detectDialogueReflectionSignal({ text: '[表情:笑]', userId: 'u1', followup: true, lastBotReply: '你好' }), null);
  const sig1 = detectDialogueReflectionSignal({
    text: '不对，我不是这个意思，我说的是另一个工具',
    userId: 'u1',
    followup: true,
    lastBotReply: '你说的是 Docker 吧',
    now,
  });
  assert.equal(sig1?.trigger, 'user_correction');

  const sig2 = detectDialogueReflectionSignal({
    text: '咋不回我呀？',
    userId: 'u1',
    lastPass: { userId: 'u1', text: '明天几点开黑', at: now - 15_000 },
    now,
  });
  assert.equal(sig2?.trigger, 'pass_followup');

  // 3. BuiltinAgentStore 防自我污染护栏：撤销后同类错误总结拒绝再次写入
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqgm-refl-guard-'));
  try {
    const store = new BuiltinAgentStore(tmpDir);
    const added = store.addReflection({ groupId: '10001', content: '群友提瓦指的是瓦罗兰特不是瓦片' });
    assert.ok(added && added.source === 'reflection');
    const rev = store.rejectReflection(added.id, { operator: 'admin' });
    assert.equal(rev.ok, true);
    const dup = store.addReflection({ groupId: '10001', content: '群友提瓦指的是瓦罗兰特不是瓦片' });
    assert.equal(dup, null, '已被驳回的反思不得再次写入');
    // 反向恢复：1 -> 0 恢复生效并解除禁重写
    const rest = store.restoreReflection(added.id, { operator: 'admin' });
    assert.equal(rest.ok, true);
    assert.equal(store.listReflections({ groupId: '10001' }).find((r) => r.id === added.id)?.active, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
