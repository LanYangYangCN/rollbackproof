import test from 'node:test';
import assert from 'node:assert/strict';

import { cloneState, countDiff, diffStates, emptyState, isEmptyDiff } from '../src/model.mjs';
import { applyOps } from '../src/apply.mjs';
import { parseSql } from '../src/load.mjs';

function build(sql) {
  const s = emptyState();
  for (const stmt of parseSql(sql)) applyOps(s, stmt.ops, { side: 'up', file: 't.sql', strict: false });
  return s;
}

test('两份相同状态没有差异', () => {
  const s = build('CREATE TABLE t (a int); CREATE INDEX i ON t (a);');
  assert.ok(isEmptyDiff(diffStates(s, cloneState(s))));
});

test('表整体消失时不再逐列/逐索引重复报', () => {
  const before = build('CREATE TABLE t (a int, b int); CREATE INDEX i ON t (a);');
  const diff = diffStates(before, emptyState());
  assert.equal(countDiff(diff), 1);
  assert.deepEqual(diff.missing[0], { kind: 'table', name: 't' });
});

test('表整体新增时只报一条', () => {
  const after = build('CREATE TABLE t (a int, b int); CREATE INDEX i ON t (a);');
  const diff = diffStates(emptyState(), after);
  assert.equal(countDiff(diff), 1);
  assert.equal(diff.extra[0].kind, 'table');
});

test('列属性变化被识别为 altered', () => {
  const before = build('CREATE TABLE t (a text)');
  const after = build('CREATE TABLE t (a text NOT NULL)');
  const diff = diffStates(before, after);
  assert.equal(diff.altered.length, 1);
  assert.equal(diff.altered[0].field, 'notNull');
});

test('默认值从有到无被识别', () => {
  const before = build("CREATE TABLE t (a text DEFAULT 'x')");
  const after = build('CREATE TABLE t (a text)');
  const diff = diffStates(before, after);
  assert.equal(diff.altered[0].field, 'default');
  assert.equal(diff.altered[0].after, null);
});

test('索引列清单变化被识别', () => {
  const before = build('CREATE TABLE t (a int, b int); CREATE INDEX i ON t (a);');
  const after = build('CREATE TABLE t (a int, b int); CREATE INDEX i ON t (b);');
  const diff = diffStates(before, after);
  assert.equal(diff.altered[0].kind, 'index');
  assert.deepEqual(diff.altered[0].before, ['a']);
});

test('枚举值变化被识别', () => {
  const before = build("CREATE TYPE s AS ENUM ('a')");
  const after = build("CREATE TYPE s AS ENUM ('a', 'b')");
  const diff = diffStates(before, after);
  assert.equal(diff.altered[0].kind, 'enum');
  assert.equal(diff.altered[0].field, 'values');
});

test('约束类型变化被识别', () => {
  const before = build('CREATE TABLE t (a int, CONSTRAINT c UNIQUE (a))');
  const after = build('CREATE TABLE t (a int, CONSTRAINT c PRIMARY KEY (a))');
  const diff = diffStates(before, after);
  assert.ok(diff.altered.some((d) => d.field === 'kind'));
});
