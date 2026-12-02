import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { QqgmEventBus, QqgmStorage, getSdkFacade } = require('../lib/ai/sdk.js');
const { AiEngine } = require('../lib/ai/engine.js');

test('事件总线：on/off/异常隔离/计数', () => {
  const bus = new QqgmEventBus();
  const got = [];
  const off = bus.on('x', (payload) => got.push(payload));
  bus.on('x', () => { throw new Error('bad handler'); });
  bus.emit('x', { n: 1 });
  assert.deepEqual(got, [{ n: 1 }]);
  assert.equal(bus.count('x'), 2);
  off();
  assert.equal(bus.count('x'), 1);
});

test('命名空间存储：不同 namespace 隔离且持久化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqgm-sdk-'));
  try {
    const storage = new QqgmStorage(dir);
    const a = storage.namespace('meme');
    const b = storage.namespace('monitor');
    a.set('k', 1);
    b.set('k', 2);
    assert.equal(a.get('k'), 1);
    assert.equal(b.get('k'), 2);
    assert.ok(existsSync(join(dir, 'data', 'qqgm-sdk', 'meme.json')));
    a.delete('k');
    assert.equal(a.get('k', 'fallback'), 'fallback');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SDK 门面是进程级稳定对象，重绑后指向新服务', () => {
  const sdk = getSdkFacade();
  assert.equal(sdk.version, '1.0.0');
  const service = {
    config: { aiModel: 'deepseek-chat' },
    _logger: { info() {}, warn() {} },
    ai: { hooks: { version: 4 } },
    ctx: { baseDir: process.cwd() },
  };
  sdk.bind(service);
  assert.equal(sdk.hooks.version, 4);
  assert.equal(sdk.config.aiModel, 'deepseek-chat');
  assert.equal(getSdkFacade(), sdk, '多次 get 必须是同一个对象');
  sdk.unbind(service);
  assert.equal(sdk.hooks, null);
});

function makeHost(events) {
  return {
    config: {
      aiProvider: 'openai-compatible',
      aiApiKey: 'sk-test',
      aiBaseUrl: 'https://api.deepseek.com',
      aiModel: 'deepseek-chat',
      aiMaxOutputTokens: 100,
    },
    logger: { info() {}, warn() {} },
    events,
    getOneBotApi: () => null,
    toGroupId: () => 1,
    extractImages: () => [],
    resolveImage: async () => '',
    sendReply: async () => {},
    readMemoryFile: async () => '',
  };
}

test('chatModel 发出 ai.request.start/end，并带 usage/finishReason', async () => {
  const bus = new QqgmEventBus();
  const seen = [];
  bus.on('ai.request.start', (payload) => seen.push(['start', payload]));
  bus.on('ai.request.end', (payload) => seen.push(['end', payload]));
  const engine = new AiEngine(makeHost(bus), {
    provider: {
      chat: async () => ({
        ok: true,
        text: 'hi',
        usage: { prompt_tokens: 10, completion_tokens: 2 },
        finishReason: 'stop',
      }),
    },
  });
  try {
    await engine.chat({ system: 's', user: 'u' });
    assert.equal(seen.length, 2);
    assert.equal(seen[0][0], 'start');
    assert.equal(seen[0][1].kind, 'private');
    assert.equal(seen[1][0], 'end');
    assert.equal(seen[1][1].status, 'ok');
    assert.equal(seen[1][1].finishReason, 'stop');
    assert.equal(seen[1][1].usage.prompt_tokens, 10);
  } finally {
    engine.dispose();
  }
});

test('失败调用也进统计，并归类 auth/timeout', async () => {
  const bus = new QqgmEventBus();
  const ends = [];
  bus.on('ai.request.end', (payload) => ends.push(payload));
  const engine = new AiEngine(makeHost(bus), {
    provider: { chat: async () => ({ ok: false, status: 401, error: 'unauthorized' }) },
  });
  try {
    await engine.chat({ system: 's', user: 'u' });
    assert.equal(ends.length, 1);
    assert.equal(ends[0].status, 'error');
    assert.equal(ends[0].errorKind, 'auth');
  } finally {
    engine.dispose();
  }
});
