import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const p = require('../lib/service.js');
const Service = p.QQGroupManagerService || p.default;

function fakeDb() {
  const memory = { render: () => 'db-memory' };
  return {
    memory,
    synced: 0,
    syncWordRules() { this.synced += 1; },
    getWordRules() {
      return {
        bannedWords: ['库违禁词'],
        strongKeywords: ['库强词'],
        whitelistKeywords: ['库白名单'],
        hasGroupRule: false,
      };
    },
    listBlacklist() { return [{ qq: '692400912', name: '鱼', at: '' }]; },
    isBlacklisted(_scope, qq) { return qq === '692400912'; },
    addBlacklist(_scope, { qq }) { return qq !== '692400912'; },
    removeBlacklist(_scope, qq) { return qq === '692400912'; },
  };
}

function makeService(db, config = {}) {
  const svc = Object.create(Service.prototype);
  svc.config = {
    databaseBackend: 'qqgm-sqlite',
    bannedWords: ['配置违禁词'],
    strongKeywords: ['配置强词'],
    groupRules: [],
    ...config,
  };
  svc.ctx = { root: { get: () => db }, baseDir: process.cwd() };
  svc._logger = { info() {}, warn() {}, debug() {} };
  svc._memoryStore = null;
  svc._dbBackendWarned = false;
  svc._dbWordsSynced = false;
  return svc;
}

test('databaseBackend=qqgm-sqlite 时记忆库走统一库', () => {
  const db = fakeDb();
  const svc = makeService(db);
  assert.equal(svc.getMemoryStore(), db.memory);
  assert.equal(db.synced, 1, '首次使用会把配置词库同步进库');
});

test('databaseBackend=qqgm-sqlite 时词库覆盖配置，并保留分群开关', () => {
  const db = fakeDb();
  const svc = makeService(db);
  const policy = svc.resolveModerationPolicy({ guildId: '1103369527' });
  assert.deepEqual(policy.bannedWords, ['库违禁词']);
  assert.deepEqual(policy.strongKeywords, ['库强词']);
  assert.deepEqual(policy.whitelistKeywords, ['库白名单']);
});

test('databaseBackend=qqgm-sqlite 时黑名单走统一库', async () => {
  const db = fakeDb();
  const svc = makeService(db);
  const session = { guildId: '1103369527' };
  assert.equal(await svc.isBlacklisted(session, '692400912'), true);
  assert.equal((await svc.getBlacklist(session))[0].name, '鱼');
  assert.equal((await svc.addToBlacklist(session, '692400912', '鱼')).ok, false);
  assert.equal((await svc.addToBlacklist(session, '123456', '')).ok, true);
  assert.equal((await svc.removeFromBlacklist(session, '692400912')).ok, true);
});

test('服务缺失时回退 builtin，不抛错', () => {
  const svc = makeService(null, { bannedWords: ['配置违禁词'], strongKeywords: ['配置强词'], memoryBackend: 'md' });
  assert.equal(svc.getMemoryStore(), null);
  const policy = svc.resolveModerationPolicy({ guildId: '1' });
  assert.deepEqual(policy.bannedWords, ['配置违禁词']);
  assert.deepEqual(policy.strongKeywords, ['配置强词']);
});
