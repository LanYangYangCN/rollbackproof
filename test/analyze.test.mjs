import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeSequence, exitCodeOf } from '../src/analyze.mjs';
import { loadBase, loadTarget } from '../src/load.mjs';
import { VERDICTS } from '../src/rules.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function analyzeCase(name) {
  const dir = join(ROOT, 'examples/fixtures', name, 'migrations');
  const basePath = join(ROOT, 'examples/fixtures', name, 'schema.sql');
  const hasBase = existsSync(basePath);
  const { migrations } = loadTarget(dir);
  const base = loadBase(hasBase ? basePath : null);
  const result = analyzeSequence({ migrations, baseState: base.state, strict: hasBase });
  return { result, hasBase, migrations };
}

const ruleIds = (findings) => findings.map((f) => f.rule);

test('reversible：两条迁移都可回滚，退出码 0', () => {
  const { result } = analyzeCase('reversible');
  assert.deepEqual(result.migrations.map((m) => m.verdict), [VERDICTS.REVERSIBLE, VERDICTS.REVERSIBLE]);
  assert.deepEqual(result.findings, []);
  assert.equal(exitCodeOf(result.findings), 0);
});

test('residual：down 名字写错 → RP002，退出码 1', () => {
  const { result } = analyzeCase('residual');
  assert.equal(result.migrations[0].verdict, VERDICTS.IRREVERSIBLE);
  assert.deepEqual(ruleIds(result.findings), ['RP002']);
  assert.match(result.findings[0].message, /idx_users_email/);
  assert.match(result.findings[0].message, /0001_add_email_index\.up\.sql 第 1 行/);
  assert.equal(exitCodeOf(result.findings), 1);
});

test('data-loss：结构可逆但数据不可恢复 → RP006，默认退出码 0', () => {
  const { result } = analyzeCase('data-loss');
  assert.equal(result.migrations[0].verdict, VERDICTS.DATA_LOSS);
  assert.deepEqual(ruleIds(result.findings), ['RP006']);
  assert.equal(exitCodeOf(result.findings), 0);
  assert.equal(exitCodeOf(result.findings, { failOnDataLoss: true }), 1);
});

test('rewrite：down 删掉旧列 → RP003；默认值改错 → RP004', () => {
  const { result } = analyzeCase('rewrite');
  assert.deepEqual(ruleIds(result.findings), ['RP003', 'RP004']);
  assert.equal(result.migrations[0].verdict, VERDICTS.IRREVERSIBLE);
  assert.equal(result.migrations[1].verdict, VERDICTS.IRREVERSIBLE);
});

test('missing-down：没有 down → RP001', () => {
  const { result } = analyzeCase('missing-down');
  assert.deepEqual(ruleIds(result.findings), ['RP001']);
  assert.equal(result.migrations[0].verdict, VERDICTS.IRREVERSIBLE);
});

test('opaque：函数迁移无法建模 → RP005，退出码 3', () => {
  const { result } = analyzeCase('opaque');
  assert.equal(result.migrations[0].verdict, VERDICTS.UNVERIFIABLE);
  assert.ok(result.migrations[0].skippedDiff);
  assert.deepEqual(ruleIds(result.findings), ['RP005', 'RP005']);
  assert.equal(exitCodeOf(result.findings), 3);
  assert.equal(exitCodeOf(result.findings, { allowUnverified: true }), 0);
});

test('no-base：引用模型外表 → RP007，弃权而不是判「可回滚」', () => {
  const { result } = analyzeCase('no-base');
  assert.equal(result.migrations[0].verdict, VERDICTS.UNVERIFIABLE);
  assert.deepEqual(ruleIds(result.findings), ['RP007', 'RP007']);
  assert.equal(exitCodeOf(result.findings), 3);
});

test('conflict：前一条改了列名，后一条仍在用旧名 → RP008（顺序验证才抓得到）', () => {
  const { result } = analyzeCase('conflict');
  assert.equal(result.migrations[0].verdict, VERDICTS.REVERSIBLE);
  assert.equal(result.migrations[1].verdict, VERDICTS.BROKEN);
  assert.ok(ruleIds(result.findings).includes('RP008'));
  assert.match(result.findings.find((f) => f.rule === 'RP008').message, /不存在的列 users\.email/);
  assert.equal(exitCodeOf(result.findings), 1);
});

test('顺序上下文：第二条迁移能看到第一条创建的表', () => {
  const { result } = analyzeCase('reversible');
  // 0002 建索引在 users 上；users 来自 base，若没有累积上下文则会 RP007
  assert.equal(result.findings.length, 0);
});

test('--ignore 让指定规则不参与判定，但记录被忽略条数', () => {
  const { result } = analyzeCase('residual');
  const ignored = new Set(['RP002']);
  const again = analyzeSequence({
    migrations: loadTarget(join(ROOT, 'examples/fixtures/residual/migrations')).migrations,
    baseState: loadBase(join(ROOT, 'examples/fixtures/residual/schema.sql')).state,
    strict: true,
    ignore: ignored,
  });
  assert.equal(again.migrations[0].verdict, VERDICTS.REVERSIBLE);
  assert.equal(again.ignored, 1);
  assert.equal(exitCodeOf(again.findings, { ignore: ignored }), 0);
  assert.equal(result.ignored, 0);
});

test('空 down 文件等价于没有 down', () => {
  const base = loadBase(null);
  const result = analyzeSequence({
    migrations: [{ id: '0001_x', up: { file: 'a.up.sql', sql: 'CREATE TABLE t (a int);' }, down: { file: 'a.down.sql', sql: '-- 待补\n' } }],
    baseState: base.state,
  });
  assert.deepEqual(ruleIds(result.findings), ['RP001']);
});
