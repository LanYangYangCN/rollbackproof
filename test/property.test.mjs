/**
 * 属性测试：随机生成「up + 精确逆操作」，结论必须零发现；
 * 再随机删掉一条 down 语句，必须被抓到。
 *
 * 这是回滚验证器最硬的一道网：手写用例只能覆盖想得到的情况，
 * 而「apply 与 diff 是否真的互逆」需要成百上千组随机状态才能压出来。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { analyzeSequence } from '../src/analyze.mjs';
import { applyOps } from '../src/apply.mjs';
import { parseSql } from '../src/load.mjs';
import { emptyState } from '../src/model.mjs';
import { VERDICTS } from '../src/rules.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES = ['text', 'integer', 'bigint', 'boolean', 'timestamptz', 'jsonb', 'numeric(10,2)', 'character varying(64)'];

const pick = (rnd, arr) => arr[Math.floor(rnd() * arr.length)];

function run(schemaSql, upSql, downSql) {
  const state = emptyState();
  for (const stmt of parseSql(schemaSql)) {
    applyOps(state, stmt.ops, { side: 'up', file: 'schema.sql', strict: false });
  }
  return analyzeSequence({
    migrations: [{ id: '0001_gen', up: { file: 'gen.up.sql', sql: upSql }, down: { file: 'gen.down.sql', sql: downSql } }],
    baseState: state,
    strict: true,
  });
}

/** 随机 up + 逐条逆操作（down 必须按 up 的逆序写，这一点和真实迁移一致）。 */
function makeCase(rnd) {
  const tables = [];
  const tableCount = 1 + Math.floor(rnd() * 2);
  for (let i = 0; i < tableCount; i++) {
    const columns = [];
    const columnCount = 2 + Math.floor(rnd() * 3);
    for (let j = 0; j < columnCount; j++) {
      columns.push({
        name: `c${j}`,
        type: pick(rnd, TYPES),
        notNull: rnd() < 0.3,
        def: rnd() < 0.2 ? (rnd() < 0.5 ? '0' : "'x'") : null,
      });
    }
    tables.push({ name: `t${i}`, columns });
  }

  const schemaSql = tables
    .map((t) => `CREATE TABLE ${t.name} (\n${t.columns
      .map((c) => `  ${c.name} ${c.type}${c.notNull ? ' NOT NULL' : ''}${c.def ? ` DEFAULT ${c.def}` : ''}`)
      .join(',\n')}\n);`)
    .join('\n');

  const current = new Map(tables.map((t) => [t.name, t.columns.map((c) => c.name)]));
  const defaults = new Map();
  for (const t of tables) for (const c of t.columns) defaults.set(`${t.name}.${c.name}`, c.def);

  const up = [];
  const down = [];
  let seq = 0;
  const opCount = 1 + Math.floor(rnd() * 5);

  for (let k = 0; k < opCount; k++) {
    const table = pick(rnd, tables).name;
    const cols = current.get(table);
    const kind = Math.floor(rnd() * 5);
    seq += 1;

    if (kind === 0 || cols.length === 0) {
      const name = `add_${seq}`;
      up.push(`ALTER TABLE ${table} ADD COLUMN ${name} ${pick(rnd, TYPES)};`);
      down.push(`ALTER TABLE ${table} DROP COLUMN ${name};`);
      cols.push(name);
      current.set(table, cols);
      defaults.set(`${table}.${name}`, null);
      continue;
    }

    if (kind === 1) {
      const name = `idx_${seq}`;
      up.push(`CREATE INDEX ${name} ON ${table} (${pick(rnd, cols)});`);
      down.push(`DROP INDEX ${name};`);
      continue;
    }

    if (kind === 2) {
      const from = pick(rnd, cols);
      const to = `${from}_r${seq}`;
      up.push(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to};`);
      down.push(`ALTER TABLE ${table} RENAME COLUMN ${to} TO ${from};`);
      current.set(table, cols.map((c) => (c === from ? to : c)));
      const d = defaults.get(`${table}.${from}`);
      defaults.delete(`${table}.${from}`);
      defaults.set(`${table}.${to}`, d);
      continue;
    }

    if (kind === 3) {
      const name = `uq_${seq}`;
      up.push(`ALTER TABLE ${table} ADD CONSTRAINT ${name} UNIQUE (${pick(rnd, cols)});`);
      down.push(`ALTER TABLE ${table} DROP CONSTRAINT ${name};`);
      continue;
    }

    const col = pick(rnd, cols);
    const original = defaults.get(`${table}.${col}`) ?? null;
    const next = original === null ? "'set'" : `'v${seq}'`;
    up.push(`ALTER TABLE ${table} ALTER COLUMN ${col} SET DEFAULT ${next};`);
    down.push(original === null
      ? `ALTER TABLE ${table} ALTER COLUMN ${col} DROP DEFAULT;`
      : `ALTER TABLE ${table} ALTER COLUMN ${col} SET DEFAULT ${original};`);
    defaults.set(`${table}.${col}`, next);
  }

  const reversed = [...down].reverse();
  return { schemaSql, up: up.join('\n'), down: reversed.join('\n'), downStatements: reversed };
}

/**
 * 变异用例：两张互不相干的表各做一件事，删掉其中一条 down 后
 * 不可能被另一条语句「顺带修好」——这样漏报就一定是工具的错，而不是用例的问题。
 */
const MUTATION_KINDS = ['addColumn', 'createIndex', 'addConstraint', 'setDefault', 'rename'];

function opFor(table, kind, tag) {
  switch (kind) {
    case 'addColumn':
      return { up: `ALTER TABLE ${table} ADD COLUMN add_${tag} text;`, down: `ALTER TABLE ${table} DROP COLUMN add_${tag};` };
    case 'createIndex':
      return { up: `CREATE INDEX idx_${table}_${tag} ON ${table} (c0);`, down: `DROP INDEX idx_${table}_${tag};` };
    case 'addConstraint':
      return { up: `ALTER TABLE ${table} ADD CONSTRAINT uq_${table}_${tag} UNIQUE (c0);`, down: `ALTER TABLE ${table} DROP CONSTRAINT uq_${table}_${tag};` };
    case 'setDefault':
      return { up: `ALTER TABLE ${table} ALTER COLUMN c0 SET DEFAULT 'v${tag}';`, down: `ALTER TABLE ${table} ALTER COLUMN c0 DROP DEFAULT;` };
    default:
      return { up: `ALTER TABLE ${table} RENAME COLUMN c0 TO c0_${tag};`, down: `ALTER TABLE ${table} RENAME COLUMN c0_${tag} TO c0;` };
  }
}

function makeMutationCase(seed) {
  const schemaSql = 'CREATE TABLE t0 (c0 text, c1 integer);\nCREATE TABLE t1 (c0 text, c1 integer);';
  const a = opFor('t0', MUTATION_KINDS[seed % MUTATION_KINDS.length], 1);
  const b = opFor('t1', MUTATION_KINDS[(seed + 2) % MUTATION_KINDS.length], 2);
  return { schemaSql, up: [a.up, b.up].join('\n'), down: [b.down, a.down].join('\n'), downs: [b.down, a.down] };
}

test('随机生成的正逆对：必须零发现且判定为可回滚', () => {
  for (let seed = 1; seed <= 120; seed++) {
    const c = makeCase(mulberry32(seed * 7919));
    const result = run(c.schemaSql, c.up, c.down);
    assert.deepEqual(
      result.findings.map((f) => `${f.rule} ${f.message}`),
      [],
      `seed=${seed}\nup:\n${c.up}\ndown:\n${c.down}`,
    );
    assert.equal(result.migrations[0].verdict, VERDICTS.REVERSIBLE, `seed=${seed}`);
  }
});

test('随机删掉一条 down 语句：必须被抓到，且规则落在残留类', () => {
  const seen = new Set();
  for (let seed = 1; seed <= 120; seed++) {
    const c = makeMutationCase(seed);
    // 先确认未变异时是干净的，否则「抓到了」可能只是别的问题
    assert.deepEqual(run(c.schemaSql, c.up, c.down).findings, [], `seed=${seed} 基线不干净`);

    const cut = seed % c.downs.length;
    const broken = c.downs.filter((_, i) => i !== cut).join('\n');
    const result = run(c.schemaSql, c.up, broken);
    const rules = new Set(result.findings.map((f) => f.rule));
    assert.ok(
      ['RP002', 'RP003', 'RP004'].some((r) => rules.has(r)),
      `seed=${seed} 漏报，cut=${cut}\nup:\n${c.up}\ndown:\n${broken}`,
    );
    for (const r of rules) seen.add(r);
  }
  assert.deepEqual([...seen].sort(), ['RP002', 'RP003', 'RP004'], '三类残留规则都应被覆盖');
});

test('同一种子重复运行结果一致（无隐藏随机性）', () => {
  const c = makeCase(mulberry32(42));
  assert.deepEqual(run(c.schemaSql, c.up, c.down).findings, run(c.schemaSql, c.up, c.down).findings);
});
