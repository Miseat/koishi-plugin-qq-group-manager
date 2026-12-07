import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeGroupRule, findGroupRule, findAiGroupRule } = require('../lib/core/group-rule.js');

test('旧版扁平规则直接可用', () => {
  const rule = normalizeGroupRule({ guildId: '1', enableAiReply: true, bannedWords: ['广告'] });
  assert.equal(rule.enableAiReply, true);
  assert.deepEqual(rule.bannedWords, ['广告']);
});

test('新版嵌套规则拍平，并覆盖旧值', () => {
  const rule = normalizeGroupRule({
    guildId: '1',
    enableAiReply: true,
    bannedWords: ['旧词'],
    ai: { enableAiReply: false, aiMessageThreshold: 12 },
    words: { bannedWords: ['新词'] },
    moderation: { blockCardMessage: false },
  });
  assert.equal(rule.enableAiReply, false);
  assert.equal(rule.aiMessageThreshold, 12);
  assert.deepEqual(rule.bannedWords, ['新词']);
  assert.equal(rule.blockCardMessage, false);
});

test('新字段为空时保留旧值', () => {
  const rule = normalizeGroupRule({
    guildId: '1',
    enableAiReply: true,
    bannedWords: ['旧词'],
    ai: {},
    words: { bannedWords: undefined },
  });
  assert.equal(rule.enableAiReply, true);
  assert.deepEqual(rule.bannedWords, ['旧词']);
});

test('按群号查找并支持自定义归一化', () => {
  const rules = [{ guildId: 'onebot:123', ai: { aiMessageThreshold: 5 } }];
  const rule = findGroupRule(rules, '123', (value) => String(value).replace(/^onebot:/, ''));
  assert.equal(rule.aiMessageThreshold, 5);
  assert.equal(findGroupRule(rules, '999', (value) => String(value)), null);
});

test('AI 分群优先 aiGroupRules，旧 groupRules 仍兼容', () => {
  const aiRules = [{ guildId: '1', aiMessageThreshold: 3 }];
  const legacy = [{ guildId: '1', aiMessageThreshold: 9, bannedWords: ['旧词'] }];

  assert.equal(findAiGroupRule(aiRules, legacy, '1').aiMessageThreshold, 3);
  assert.equal(findAiGroupRule(aiRules, legacy, '1').bannedWords, undefined);
  assert.equal(findAiGroupRule([], legacy, '1').aiMessageThreshold, 9);

  const onlyModeration = [{ guildId: '2', bannedWords: ['广告'] }];
  assert.equal(findAiGroupRule([], onlyModeration, '2'), null, '只有管控字段不算 AI 分群');
});
