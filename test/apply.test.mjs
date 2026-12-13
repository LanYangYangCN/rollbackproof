import test from 'node:test';
import assert from 'node:assert/strict';

import { applyOps } from '../src/apply.mjs';
import { parseSql } from '../src/load.mjs';
import { emptyState } from '../src/model.mjs';

function run(state, sql, ctx = {}) {
  const events = [];
  const origins = new Map();
  for (const stmt of parseSql(sql)) {
    const res = applyOps(state, stmt.ops, { side: 'up', file: 't.sql', strict: false, origins, ...ctx });
    events.push(...res.events);
  }
  return events;
}

const rules = (events) => events.map((e) => e.rule);

test('建表后列与约束进入模型', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (id bigint NOT NULL PRIMARY KEY, name text)');
  assert.deepEqual(Object.keys(s.tables.t.columns).sort(), ['id', 'name']);
  assert.equal(s.tables.t.columns.id.notNull, true);
  assert.ok(s.tables.t.constraints.t_pkey);
});

test('重复建表报 RP008，IF NOT EXISTS 则静默', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int)');
  assert.deepEqual(rules(run(s, 'CREATE TABLE t (a int)')), ['RP008']);
  assert.deepEqual(rules(run(s, 'CREATE TABLE IF NOT EXISTS t (a int)')), []);
});

test('给不存在的表加列：非 strict 记 RP007，strict 记 RP008', () => {
  const s = emptyState();
  assert.deepEqual(rules(run(s, 'ALTER TABLE ghost ADD COLUMN a int')), ['RP007']);
  const s2 = emptyState();
  assert.deepEqual(rules(run(s2, 'ALTER TABLE ghost ADD COLUMN a int', { strict: true })), ['RP008']);
});

test('RP007 不会隐式建表（否则回滚后会留下空表）', () => {
  const s = emptyState();
  run(s, 'ALTER TABLE ghost ADD COLUMN a int');
  assert.deepEqual(Object.keys(s.tables), []);
});

test('删列连带删掉引用它的索引与约束', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int, b int, CONSTRAINT t_a_key UNIQUE (a))');
  run(s, 'CREATE INDEX idx_a ON t (a)');
  run(s, 'ALTER TABLE t DROP COLUMN a');
  assert.deepEqual(Object.keys(s.tables.t.columns), ['b']);
  assert.deepEqual(Object.keys(s.indexes), []);
  assert.deepEqual(Object.keys(s.tables.t.constraints), []);
});

test('重命名列会同步索引与约束里的列名', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int)');
  run(s, 'CREATE INDEX idx_a ON t (a)');
  run(s, 'ALTER TABLE t RENAME COLUMN a TO b');
  assert.equal(s.tables.t.columns.b.name, 'b');
  assert.deepEqual(s.indexes.idx_a.columns, ['b']);
});

test('重命名表会同步索引所属表与外键指向', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (id bigint NOT NULL PRIMARY KEY)');
  run(s, 'CREATE TABLE child (id bigint NOT NULL PRIMARY KEY, t_id bigint, CONSTRAINT child_t_fkey FOREIGN KEY (t_id) REFERENCES t (id))');
  run(s, 'CREATE INDEX idx_t_id ON t (id)');
  run(s, 'ALTER TABLE t RENAME TO parent');
  assert.equal(s.indexes.idx_t_id.table, 'parent');
  assert.equal(s.tables.child.constraints.child_t_fkey.ref, 'parent');
});

test('索引引用不存在的列 → RP008 且索引不入模型', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int)');
  assert.deepEqual(rules(run(s, 'CREATE INDEX idx_bad ON t (missing)')), ['RP008']);
  assert.deepEqual(Object.keys(s.indexes), []);
});

test('表达式索引跳过列校验（静态无法判断）', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (email text)');
  assert.deepEqual(rules(run(s, 'CREATE INDEX idx_lower ON t (lower(email))')), []);
  assert.deepEqual(Object.keys(s.indexes), ['idx_lower']);
});

test('删表连带删索引', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int)');
  run(s, 'CREATE INDEX idx_a ON t (a)');
  run(s, 'DROP TABLE t');
  assert.deepEqual(Object.keys(s.indexes), []);
});

test('DROP INDEX 不存在：报 RP008；带 IF EXISTS 静默', () => {
  const s = emptyState();
  assert.deepEqual(rules(run(s, 'DROP INDEX idx_none')), ['RP008']);
  assert.deepEqual(rules(run(s, 'DROP INDEX IF EXISTS idx_none')), []);
});

test('up 里删列/删表/改类型都记 RP006 数据代价', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int, b text)');
  const ev = run(s, 'ALTER TABLE t DROP COLUMN b');
  assert.deepEqual(rules(ev), ['RP006']);
  assert.equal(ev[0].dataLoss, 'DROP_COLUMN');

  const s2 = emptyState();
  run(s2, 'CREATE TABLE t (a int)');
  assert.deepEqual(rules(run(s2, 'DROP TABLE t')), ['RP006']);

  const s3 = emptyState();
  run(s3, 'CREATE TABLE t (a int)');
  const ev3 = run(s3, 'ALTER TABLE t ALTER COLUMN a TYPE bigint');
  assert.equal(ev3[0].dataLoss, 'TYPE_CHANGE');
});

test('down 侧删列不记数据代价（删的是 up 刚加的列）', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int, b text)');
  assert.deepEqual(rules(run(s, 'ALTER TABLE t DROP COLUMN b', { side: 'down' })), []);
});

test('枚举重复值报 RP008，IF NOT EXISTS 静默', () => {
  const s = emptyState();
  run(s, "CREATE TYPE st AS ENUM ('a')");
  assert.deepEqual(rules(run(s, "ALTER TYPE st ADD VALUE 'a'")), ['RP008']);
  assert.deepEqual(rules(run(s, "ALTER TYPE st ADD VALUE IF NOT EXISTS 'a'")), []);
  assert.deepEqual(rules(run(s, "ALTER TYPE ghost ADD VALUE 'a'")), ['RP007']);
});

test('重命名撞名报 RP008', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int, b int)');
  assert.deepEqual(rules(run(s, 'ALTER TABLE t RENAME COLUMN a TO b')), ['RP008']);
});

test('ADD CONSTRAINT 重名报 RP008', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int)');
  run(s, 'ALTER TABLE t ADD CONSTRAINT t_a_key UNIQUE (a)');
  assert.deepEqual(rules(run(s, 'ALTER TABLE t ADD CONSTRAINT t_a_key UNIQUE (a)')), ['RP008']);
});

test('DROP CONSTRAINT 不存在：报 RP008；IF EXISTS 静默', () => {
  const s = emptyState();
  run(s, 'CREATE TABLE t (a int)');
  assert.deepEqual(rules(run(s, 'ALTER TABLE t DROP CONSTRAINT nope')), ['RP008']);
  assert.deepEqual(rules(run(s, 'ALTER TABLE t DROP CONSTRAINT IF EXISTS nope')), []);
});
