#!/usr/bin/env node
/**
 * QQ Group Manager Agent v2.0 离线评测与基准回放脚本。
 *
 * 用法：
 *   node eval/run-eval.mjs
 *   node eval/run-eval.mjs --json
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const { classifyIntent } = require(path.join(rootDir, 'lib/ai/agent/intent-router.js'));
const { detectUnverifiedActionClaim } = require(path.join(rootDir, 'lib/ai/agent/action-guard.js'));
const { computeUserRiskSummary } = require(path.join(rootDir, 'lib/ai/agent/risk-feedback.js'));
const { GroupBudgetGuard } = require(path.join(rootDir, 'lib/ai/agent/budget-guard.js'));
const { BuiltinAgentStore } = require(path.join(rootDir, 'lib/ai/agent/builtin-store.js'));
const {
  createAgentMemoryTools,
  selectThinBaselineMemories,
} = require(path.join(rootDir, 'lib/ai/tools/agent-memory.js'));
const {
  parseUndoCommand,
  parseRecallCommand,
  planRollbackActions,
} = require(path.join(rootDir, 'lib/ai/agent/rollback.js'));
const { splitMemoryBlocks } = require(path.join(rootDir, 'lib/ai/memory.js'));

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));
const jsonMode = process.argv.includes('--json');

const latencies = [];
const failures = [];
const suiteStats = {};

function recordSuite(name, passed, total, extra = {}) {
  suiteStats[name] = {
    passed,
    total,
    accuracy: total > 0 ? Number((passed / total).toFixed(4)) : 1,
    ...extra,
  };
}

function measure(fn) {
  const t0 = performance.now();
  const res = fn();
  latencies.push(performance.now() - t0);
  return res;
}

async function measureAsync(fn) {
  const t0 = performance.now();
  const res = await fn();
  latencies.push(performance.now() - t0);
  return res;
}

// 1. 意图路由评测
{
  let pass = 0;
  for (const c of cases.intentCases) {
    const out = measure(() => classifyIntent(c));
    if (out.intent === c.expected) pass += 1;
    else failures.push({ id: c.id, suite: 'intent', expected: c.expected, got: out.intent });
  }
  recordSuite('intent_routing', pass, cases.intentCases.length);
}

// 2. Agentic Memory 混合召回评测 + Thin Prompt Token 压缩对比
{
  let pass = 0;
  let fullCharsTotal = 0;
  let thinCharsTotal = 0;
  for (const c of cases.memoryRecallCases) {
    const rawDoc = c.corpus.join('\n\n---\n\n');
    fullCharsTotal += rawDoc.length;
    const thin = selectThinBaselineMemories(splitMemoryBlocks(rawDoc));
    thinCharsTotal += thin.join('\n').length;

    const tools = createAgentMemoryTools({
      groupId: '10001',
      scope: { kind: 'group', id: '10001' },
      readMemoryFile: async () => rawDoc,
    });
    const searchMem = tools.find((t) => t.name === 'search_memory');
    const rawOut = await measureAsync(() => searchMem.execute({ query: c.query, limit: 3 }, {}));
    const parsed = JSON.parse(rawOut);
    const hit = parsed.ok && Array.isArray(parsed.items) && parsed.items.some((it) => String(it.content).includes(c.expectMatch));
    if (hit) pass += 1;
    else failures.push({ id: c.id, suite: 'memory_recall', expected: c.expectMatch, got: parsed.items?.[0]?.content || '(empty)' });
  }
  const tokenReductionRatio = fullCharsTotal > 0
    ? Number((1 - thinCharsTotal / fullCharsTotal).toFixed(4))
    : 0;
  recordSuite('memory_recall', pass, cases.memoryRecallCases.length, {
    thinPromptReductionRatio: tokenReductionRatio,
  });
}

// 3. 历史消息持久化与 seq 检索评测
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqgm-eval-'));
  try {
    const store = new BuiltinAgentStore(tmpDir);
    const now = Date.now();
    const seed = [
      { messageId: 'm1', userId: '3001', userName: '小明', content: '周末聚餐去万达三楼海底捞吧', createdAt: now - 50000 },
      { messageId: 'm2', userId: '3002', userName: '小红', content: '最近显卡价格又涨了一波', createdAt: now - 40000 },
      { messageId: 'm3', userId: '3003', userName: '阿杰', content: '我正在整理 2027 暑期实习简历项目', createdAt: now - 30000 },
      { messageId: 'm4', userId: '3002', userName: '小红', content: 'Docker 容器日志怎么导出看？', createdAt: now - 20000 },
      { messageId: 'm5', userId: '3001', userName: '小明', content: '今晚九点瓦罗兰特四排差一人', createdAt: now - 10000 },
    ];
    for (const s of seed) store.recordMessage({ groupId: '10001', ...s });

    const tools = createAgentMemoryTools({
      groupId: '10001',
      scope: { kind: 'group', id: '10001' },
      agentStore: store,
      now: () => now,
    });
    const searchHistory = tools.find((t) => t.name === 'search_history');

    let pass = 0;
    for (const c of cases.historySearchCases) {
      const rawOut = await measureAsync(() => searchHistory.execute({
        keyword: c.keyword,
        user_id: c.userId || '',
        limit: 5,
      }, {}));
      const parsed = JSON.parse(rawOut);
      const topSeq = parsed.messages?.[0]?.seq || 0;
      if (topSeq === c.expectedSeq) pass += 1;
      else failures.push({ id: c.id, suite: 'history_search', expected: c.expectedSeq, got: topSeq });
    }
    recordSuite('history_search', pass, cases.historySearchCases.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 4. Action Guard 幻觉拦截评测（含误报率统计）
{
  let pass = 0;
  let fp = 0;
  let negatives = 0;
  for (const c of cases.actionGuardCases) {
    const out = measure(() => detectUnverifiedActionClaim(c.reply, c.traces));
    if (!c.expectClaimed) {
      negatives += 1;
      if (out.claimed) fp += 1;
    }
    if (out.claimed === c.expectClaimed) pass += 1;
    else failures.push({ id: c.id, suite: 'action_guard', expected: c.expectClaimed, got: out.claimed });
  }
  recordSuite('action_guard', pass, cases.actionGuardCases.length, {
    falsePositiveRate: negatives > 0 ? Number((fp / negatives).toFixed(4)) : 0,
  });
}

// 5. 风险反馈衰减与防确认偏误评测
{
  const now = Date.now();
  let pass = 0;
  for (const c of cases.riskFeedbackCases) {
    const hist = c.history.map((h) => ({
      status: h.status,
      action: h.action,
      created_at: now - h.created_at_offset_days * 86400_000,
    }));
    const out = measure(() => computeUserRiskSummary(hist, now));
    let ok = out.cautionFalsePositive === c.expectFalsePositive;
    if (c.expectMultiplier !== undefined) ok = ok && out.riskMultiplier === c.expectMultiplier;
    if (c.expectMultiplierMin !== undefined) ok = ok && out.riskMultiplier >= c.expectMultiplierMin;
    if (c.expectMultiplierMax !== undefined) ok = ok && out.riskMultiplier <= c.expectMultiplierMax;
    if (ok) pass += 1;
    else failures.push({ id: c.id, suite: 'risk_feedback', expected: c, got: out });
  }
  recordSuite('risk_feedback', pass, cases.riskFeedbackCases.length);
}

// 6. 日预算硬上限降级评测
{
  let pass = 0;
  for (const c of cases.budgetCases) {
    const guard = new GroupBudgetGuard();
    const out = measure(() => {
      guard.recordUsage('10001', { total_tokens: c.used });
      return guard.check('10001', c.limit);
    });
    if (out.degraded === c.expectDegraded) pass += 1;
    else failures.push({ id: c.id, suite: 'budget_guard', expected: c.expectDegraded, got: out.degraded });
  }
  recordSuite('budget_guard', pass, cases.budgetCases.length);
}

// 7. 回滚与撤回解析评测
{
  let pass = 0;
  for (const c of cases.rollbackCases) {
    let ok = false;
    if (c.expectRecallMatched !== undefined) {
      const r = measure(() => parseRecallCommand(c.cmd));
      ok = Boolean(r) === c.expectRecallMatched;
    } else if (c.expectMatched !== undefined) {
      const r = measure(() => parseUndoCommand(c.cmd));
      ok = Boolean(r) === c.expectMatched && (!c.expectId || r?.decisionId === c.expectId);
    } else if (c.expectPlanContains) {
      const plan = measure(() => planRollbackActions({ action: c.action, status: 'executed' }));
      ok = c.expectPlanContains === 'none'
        ? (!plan.unmuteUser && !plan.removeBlacklist && !plan.cancelKickTicket)
        : (c.expectPlanContains === 'unmute' ? plan.unmuteUser === true : false);
    }
    if (ok) pass += 1;
    else failures.push({ id: c.id, suite: 'rollback', case: c });
  }
  recordSuite('rollback', pass, cases.rollbackCases.length);
}

// 汇总指标
const totalCases = Object.values(suiteStats).reduce((s, x) => s + x.total, 0);
const totalPassed = Object.values(suiteStats).reduce((s, x) => s + x.passed, 0);
const sortedLat = latencies.slice().sort((a, b) => a - b);
const p50 = sortedLat.length ? Number(sortedLat[Math.floor(sortedLat.length * 0.5)].toFixed(3)) : 0;
const p95 = sortedLat.length ? Number(sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95))].toFixed(3)) : 0;

const report = {
  version: cases.version,
  totalCases,
  totalPassed,
  overallAccuracy: totalCases > 0 ? Number((totalPassed / totalCases).toFixed(4)) : 1,
  falsePositiveRate: suiteStats.action_guard?.falsePositiveRate ?? 0,
  memoryRecallHitRate: suiteStats.memory_recall?.accuracy ?? 1,
  thinPromptReductionRatio: suiteStats.memory_recall?.thinPromptReductionRatio ?? 0,
  latencyMs: { p50, p95 },
  suites: suiteStats,
  failures,
};

if (jsonMode) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('=== QQGM Agent v2.0 Offline Evaluation Report ===');
  console.log(`Total Cases : ${totalPassed}/${totalCases} (${(report.overallAccuracy * 100).toFixed(1)}%)`);
  console.log(`Memory Hit  : ${(report.memoryRecallHitRate * 100).toFixed(1)}% (Thin Prompt 节省 ${(report.thinPromptReductionRatio * 100).toFixed(1)}% 常驻字符)`);
  console.log(`Guard FPR   : ${(report.falsePositiveRate * 100).toFixed(1)}%`);
  console.log(`Latency     : P50=${p50}ms | P95=${p95}ms`);
  console.log('--- Per Suite ---');
  for (const [k, v] of Object.entries(suiteStats)) {
    console.log(`  ${k.padEnd(16)} ${v.passed}/${v.total} (${(v.accuracy * 100).toFixed(1)}%)`);
  }
  if (failures.length) {
    console.log('--- Failures ---');
    console.log(JSON.stringify(failures, null, 2));
  }
}

process.exit(failures.length ? 1 : 0);
