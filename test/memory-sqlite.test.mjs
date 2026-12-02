import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { SqliteMemoryStore } = require('../lib/memory/sqlite-store.js');

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'qqgm-memory-'));
  return { store: new SqliteMemoryStore(join(dir, 'memory.sqlite')), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('SQLite 记忆：写、读、搜索、删除', () => {
  const { store, cleanup } = tempStore();
  try {
    const scope = { kind: 'group', id: '1103369527' };
    store.add(scope, { content: '群友喜欢短句', label: '自动归纳', category: '偏好' });
    store.add(scope, { content: '群主是 Miseat', label: '自动归纳', category: '事实' });

    const text = store.render(scope);
    assert.match(text, /群友喜欢短句/);
    assert.match(text, /群主是 Miseat/);
    assert.match(text, /自动归纳/);

    assert.deepEqual(store.search(scope, '短句'), ['群友喜欢短句']);
    assert.equal(store.search(scope, '不存在').length, 0);

    const removed = store.deleteByKeyword(scope, '短句');
    assert.equal(removed, 1);
    assert.equal(store.search(scope, '短句').length, 0);
    assert.equal(store.search(scope, 'Miseat').length, 1);
  } finally {
    store.close();
    cleanup();
  }
});

test('SQLite 记忆：commit 替换旧条目，不重复插入', () => {
  const { store, cleanup } = tempStore();
  try {
    const scope = { kind: 'group', id: '1' };
    store.add(scope, { content: '旧的一条', label: '自动归纳' });
    store.commit(scope, { add: '压缩后的新条目', remove: ['旧的一条'], category: '梗' });
    const text = store.render(scope);
    assert.doesNotMatch(text, /旧的一条/);
    assert.match(text, /压缩后的新条目/);
    assert.match(text, /自动归纳 · 梗/);
    // 同内容重复 add 不新增
    store.add(scope, { content: '压缩后的新条目', label: '自动归纳' });
    assert.equal(store.search(scope, '压缩后的新条目').length, 1);
  } finally {
    store.close();
    cleanup();
  }
});

test('SQLite 迁移：从 MD 块导入', () => {
  const { store, cleanup } = tempStore();
  try {
    const scope = { kind: 'private', id: '42' };
    store.replaceFromMarkdown(scope, `## 2026/12/2 19:00:00 · 自动归纳 · 偏好\n喜欢短句\n\n---\n\n## 2026/12/2 18:00:00 · 用户 42\n记住这句话\n`);
    const text = store.render(scope);
    assert.match(text, /喜欢短句/);
    assert.match(text, /记住这句话/);
    assert.equal(store.list(scope).length, 2);
  } finally {
    store.close();
    cleanup();
  }
});
