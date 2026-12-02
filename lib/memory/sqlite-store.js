/**
 * 主插件记忆库的 SQLite 适配器。
 *
 * 只做存储，不依赖 WebUI/管理插件；没有这个文件时主插件仍走 MD。
 * 对外方法保持和现有服务层一致：render / add / commit / search / deleteByKeyword。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  category TEXT,
  label TEXT,
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_scope_hash
  ON memories(scope_kind, scope_id, hash) WHERE active=1;
CREATE INDEX IF NOT EXISTS idx_mem_scope ON memories(scope_kind, scope_id, active);
CREATE INDEX IF NOT EXISTS idx_mem_time ON memories(created_at);
`;
function scopeKey(scope) {
    const kind = String(scope && scope.kind || 'global');
    const id = String(scope && scope.id || '');
    return { kind, id };
}
function hashOf(content) {
    return crypto.createHash('sha1').update(String(content).trim()).digest('hex');
}
function stampOf(ms) {
    return new Date(Number(ms) || Date.now()).toLocaleString('zh-CN', { hour12: false });
}
class SqliteMemoryStore {
    constructor(file) {
        this.file = file;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        this.db = new DatabaseSync(file);
        this.db.exec('PRAGMA journal_mode=WAL');
        this.db.exec('PRAGMA synchronous=NORMAL');
        this.db.exec('PRAGMA busy_timeout=3000');
        this.db.exec(SCHEMA);
    }
    key(scope) {
        return scopeKey(scope);
    }
    add(scope, { content, label, category } = {}) {
        const text = String(content || '').trim();
        if (!text)
            return '';
        const { kind, id } = this.key(scope);
        const now = Date.now();
        const hash = hashOf(text);
        const exists = this.db.prepare('SELECT id FROM memories WHERE scope_kind=? AND scope_id=? AND hash=? AND active=1').get(kind, id, hash);
        if (exists) {
            this.db.prepare('UPDATE memories SET updated_at=? WHERE id=?').run(now, exists.id);
        }
        else {
            this.db.prepare(`
        INSERT INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)
        VALUES(?,?,?,?,?,?,?,?,1)
      `).run(kind, id, category || null, label || null, text, hash, now, now);
        }
        return `## ${stampOf(now)} · ${label || '自动归纳'}\n${text}`;
    }
    commit(scope, { add, remove, label = '自动归纳', category } = {}) {
        const text = String(add || '').trim();
        if (!text)
            return '';
        const { kind, id } = this.key(scope);
        this.db.exec('BEGIN');
        try {
            for (const old of remove || []) {
                this.db.prepare('DELETE FROM memories WHERE scope_kind=? AND scope_id=? AND content=?').run(kind, id, String(old || '').trim());
            }
            this.db.exec('COMMIT');
        }
        catch (error) {
            try {
                this.db.exec('ROLLBACK');
            }
            catch { /* ignore */ }
            throw error;
        }
        const fullLabel = category ? `${label} · ${category}` : label;
        return this.add(scope, { content: text, label: fullLabel, category });
    }
    render(scope) {
        const { kind, id } = this.key(scope);
        const rows = this.db.prepare(`
      SELECT label, content, created_at FROM memories
      WHERE scope_kind=? AND scope_id=? AND active=1 ORDER BY created_at, id
    `).all(kind, id);
        return rows.map((row) => `## ${stampOf(row.created_at)} · ${row.label || '记忆'}\n${row.content}`).join('\n\n---\n\n')
            + (rows.length ? '\n' : '');
    }
    replaceFromMarkdown(scope, markdown) {
        const { kind, id } = this.key(scope);
        const blocks = String(markdown || '')
            .split(/\r?\n---\r?\n/)
            .map((block) => block.trim())
            .filter(Boolean);
        this.db.exec('BEGIN');
        try {
            this.db.prepare('DELETE FROM memories WHERE scope_kind=? AND scope_id=?').run(kind, id);
            for (const block of blocks) {
                const match = /^##\s+(.+?)\s+·\s+(.+?)\n([\s\S]*)$/.exec(block);
                if (!match)
                    continue;
                const [, stamp, label, content] = match;
                const parts = label.trim().split(/\s*·\s*/);
                const category = parts.length > 1 ? parts.pop() : null;
                const cleanLabel = parts.join(' · ');
                this.db.prepare(`
          INSERT INTO memories(scope_kind, scope_id, category, label, content, hash, created_at, updated_at, active)
          VALUES(?,?,?,?,?,?,?,?,1)
        `).run(kind, id, category, cleanLabel, content.trim(), hashOf(content), Date.parse(stamp) || Date.now(), Date.now());
            }
            this.db.exec('COMMIT');
        }
        catch (error) {
            try {
                this.db.exec('ROLLBACK');
            }
            catch { /* ignore */ }
            throw error;
        }
    }
    search(scope, keyword, limit = 8) {
        const { kind, id } = this.key(scope);
        const kw = String(keyword || '').trim();
        const n = Math.max(1, Math.min(100, Number(limit) || 8));
        if (!kw) {
            return this.db.prepare(`
        SELECT content FROM memories WHERE scope_kind=? AND scope_id=? AND active=1
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(kind, id, n).map((row) => row.content).reverse();
        }
        return this.db.prepare(`
      SELECT content FROM memories WHERE scope_kind=? AND scope_id=? AND active=1
        AND (content LIKE ? OR label LIKE ?)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(kind, id, `%${kw}%`, `%${kw}%`, n).map((row) => row.content).reverse();
    }
    deleteByKeyword(scope, keyword) {
        const { kind, id } = this.key(scope);
        const kw = String(keyword || '').trim();
        if (!kw)
            return 0;
        const result = this.db.prepare(`
      DELETE FROM memories WHERE scope_kind=? AND scope_id=? AND content LIKE ?
    `).run(kind, id, `%${kw}%`);
        return Number(result.changes || 0);
    }
    list(scope, { query = '', category = '', limit = 200 } = {}) {
        const { kind, id } = this.key(scope);
        let sql = 'SELECT * FROM memories WHERE scope_kind=? AND scope_id=? AND active=1';
        const params = [kind, id];
        if (category) {
            sql += ' AND category=?';
            params.push(category);
        }
        if (query) {
            sql += ' AND (content LIKE ? OR label LIKE ?)';
            params.push(`%${query}%`, `%${query}%`);
        }
        sql += ' ORDER BY created_at DESC, id DESC LIMIT ?';
        params.push(Math.max(1, Math.min(500, Number(limit) || 200)));
        return this.db.prepare(sql).all(...params);
    }
    update(id, { content, category } = {}) {
        const text = String(content || '').trim();
        if (!text)
            return false;
        const result = this.db.prepare(`
      UPDATE memories SET content=?, category=?, hash=?, updated_at=? WHERE id=? AND active=1
    `).run(text, category || null, hashOf(text), Date.now(), Number(id));
        return Number(result.changes || 0) > 0;
    }
    remove(id) {
        const result = this.db.prepare('UPDATE memories SET active=0, updated_at=? WHERE id=? AND active=1')
            .run(Date.now(), Number(id));
        return Number(result.changes || 0) > 0;
    }
    close() {
        try {
            this.db.close();
        }
        catch { /* ignore */ }
    }
}
module.exports = { SqliteMemoryStore };
