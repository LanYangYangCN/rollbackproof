#!/usr/bin/env node
/**
 * 端到端演示 —— 七个场景，每个都断言**结论正确**，而不是「能跑通」。
 *
 * 纪律：`assert.ok(result)` 这种断言等于没断言。这里每条都断言到
 * 具体的结论枚举值、规则 ID、退出码，否则 demo 只是装饰。
 *
 * 运行：npm run demo
 */

import assert from 'node:assert/strict';
import {
  analyzeSequence, applyOps, emptyState, exitCodeOf, parseSql,
  RULES_BY_ID, VERDICTS,
} from '../src/index.mjs';

const BASE_SCHEMA = `CREATE TABLE users (
  id integer PRIMARY KEY,
  email varchar(255) NOT NULL,
  nickname text,
  created_at timestamp with time zone DEFAULT now()
);`;

const mig = (id, up, down) => ({
  id,
  format: 'paired',
  up: { file: `${id}.up.sql`, sql: up },
  down: down === null ? null : { file: `${id}.down.sql`, sql: down },
});

function baseState() {
  const state = emptyState();
  for (const stmt of parseSql(BASE_SCHEMA)) {
    applyOps(state, stmt.ops, { side: 'up', file: 'schema.sql', strict: false });
  }
  return state;
}

let sceneNo = 0;
let checks = 0;

function scene(title) {
  sceneNo += 1;
  console.log(`\n场景 ${sceneNo}：${title}`);
}

function expect(label, actual, wanted) {
  checks += 1;
  assert.deepEqual(actual, wanted, `${label}：期望 ${JSON.stringify(wanted)}，实际 ${JSON.stringify(actual)}`);
  console.log(`  ✓ ${label} → ${JSON.stringify(actual)}`);
}

function note(text) {
  checks += 1;
  console.log(`  ✓ ${text}`);
}

/** 收集每个场景的发现，末尾断言「演示走遍了每一条规则」。 */
const demoFindings = [];

/** strict 对应 CLI 的「是否提供 --base」：声称知道起点，就对不上要报硬错。 */
function run(migrations, { strict = true, base = baseState(), ...opts } = {}) {
  const analysis = analyzeSequence({ migrations, baseState: base, strict });
  for (const m of analysis.migrations) demoFindings.push([m.id, m.findings]);
  return { analysis, exitCode: exitCodeOf(analysis.findings, opts) };
}

// ---------------------------------------------------------------
scene('一条写对的迁移对：加列 → 删列');
{
  const { analysis, exitCode } = run([
    mig(
      '0001_add_avatar',
      'ALTER TABLE users ADD COLUMN avatar bytea;',
      'ALTER TABLE users DROP COLUMN avatar;',
    ),
  ]);
  expect('结论', analysis.migrations[0].verdict, VERDICTS.REVERSIBLE);
  expect('发现条数', analysis.findings.length, 0);
  expect('退出码', exitCode, 0);
}

// ---------------------------------------------------------------
scene('down 里索引名写错，被 IF EXISTS 吞掉');
{
  const { analysis, exitCode } = run([
    mig(
      '0001_add_email_index',
      'CREATE INDEX idx_users_email ON users (email);',
      'DROP INDEX IF EXISTS idx_users_email_old;',
    ),
  ]);
  expect('结论', analysis.migrations[0].verdict, VERDICTS.IRREVERSIBLE);
  expect('规则', analysis.findings.map((f) => f.rule), ['RP002']);
  // 报告要能说清「这个残留对象是谁建的」，否则用户还得自己翻文件
  assert.match(analysis.findings[0].message, /idx_users_email/);
  assert.match(analysis.findings[0].message, /0001_add_email_index\.up\.sql 第 1 行创建/);
  note('残留报告带创建来源（文件名 + 行号）');
  expect('退出码', exitCode, 1);
}

// ---------------------------------------------------------------
scene('两个 PR 并发改同一张表：按顺序叠起来第二条直接跑不通');
{
  // 0001 把 email 改名；0002 还在旧列名上建索引。
  // 单独看 0002 完全合法（对着基线 email 存在），只有按顺序叠起来才暴露。
  const { analysis, exitCode } = run([
    mig(
      '0001_rename_email',
      'ALTER TABLE users RENAME COLUMN email TO email_address;',
      'ALTER TABLE users RENAME COLUMN email_address TO email;',
    ),
    mig(
      '0002_index_email',
      'CREATE INDEX idx_users_email ON users (email);',
      'DROP INDEX idx_users_email;',
    ),
  ]);
  expect('0001 结论', analysis.migrations[0].verdict, VERDICTS.REVERSIBLE);
  expect('0002 结论', analysis.migrations[1].verdict, VERDICTS.BROKEN);
  expect('0002 规则', [...new Set(analysis.migrations[1].findings.map((f) => f.rule))], ['RP008']);
  expect('退出码', exitCode, 1);
}

// ---------------------------------------------------------------
scene('结构可逆但数据回不来：DROP COLUMN 之后 down 只能加回空列');
{
  const migrations = [
    mig(
      '0001_drop_nickname',
      'ALTER TABLE users DROP COLUMN nickname;',
      'ALTER TABLE users ADD COLUMN nickname text;',
    ),
  ];
  const relaxed = run(migrations);
  expect('结论', relaxed.analysis.migrations[0].verdict, VERDICTS.DATA_LOSS);
  expect('规则', relaxed.analysis.findings.map((f) => f.rule), ['RP006']);
  expect('默认退出码（只记账不拦）', relaxed.exitCode, 0);

  const gated = run(migrations, { failOnDataLoss: true });
  expect('--fail-on-data-loss 退出码', gated.exitCode, 1);
  expect('结论不因门禁而变', gated.analysis.migrations[0].verdict, VERDICTS.DATA_LOSS);
}

// ---------------------------------------------------------------
scene('出现建不了模的对象：整体弃权，不落进「无问题」分支');
{
  const migrations = [
    mig(
      '0001_add_trigger',
      `CREATE FUNCTION touch_updated_at() RETURNS trigger AS $$
       BEGIN NEW.created_at := now(); RETURN NEW; END;
       $$ LANGUAGE plpgsql;
       CREATE TRIGGER users_touch BEFORE UPDATE ON users
         FOR EACH ROW EXECUTE FUNCTION touch_updated_at();`,
      `DROP TRIGGER users_touch ON users;
       DROP FUNCTION touch_updated_at();`,
    ),
  ];
  const { analysis, exitCode } = run(migrations);
  expect('结论', analysis.migrations[0].verdict, VERDICTS.UNVERIFIABLE);
  expect('跳过结构比对', analysis.migrations[0].skippedDiff, true);
  expect('规则', [...new Set(analysis.findings.map((f) => f.rule))], ['RP005']);
  expect('退出码（证据不足）', exitCode, 3);

  const lenient = run(migrations, { allowUnverified: true });
  expect('--allow-unverified 退出码', lenient.exitCode, 0);
  expect('但结论仍是不可验证', lenient.analysis.migrations[0].verdict, VERDICTS.UNVERIFIABLE);
}

// ---------------------------------------------------------------
scene('模型外对象：没给基线时跳过（RP007），给了基线就是硬错（RP008）');
{
  const migrations = [
    mig(
      '0001_add_note',
      'ALTER TABLE orders ADD COLUMN note text;',
      'ALTER TABLE orders DROP COLUMN note;',
    ),
  ];
  // 不给基线：不知道 orders 长什么样 → 弃权
  const loose = run(migrations, { strict: false, base: emptyState() });
  expect('无基线结论', loose.analysis.migrations[0].verdict, VERDICTS.UNVERIFIABLE);
  expect('无基线规则', [...new Set(loose.analysis.findings.map((f) => f.rule))], ['RP007']);
  expect('无基线退出码', loose.exitCode, 3);

  // 给了基线：声称知道起点，却对不上 → 硬错
  const strict = run(migrations);
  expect('有基线结论', strict.analysis.migrations[0].verdict, VERDICTS.BROKEN);
  expect('有基线规则', [...new Set(strict.analysis.findings.map((f) => f.rule))], ['RP008']);
  expect('有基线退出码', strict.exitCode, 1);
}

// ---------------------------------------------------------------
scene('类型同义词不该产生误报');
{
  // 基线是 varchar(255)，down 写成 character varying(255) —— PG 里是同一个类型。
  // 不做归一化就会多报一条 RP004「定义被改写」，属于纯误报。
  // 注意：改类型本身是数据代价（RP006），所以结论是「可回滚（数据不可恢复）」，
  // 这里要验的是「结构比对没有误报」，不是「结论是干净的」。
  const { analysis, exitCode } = run([
    mig(
      '0001_widen_email',
      'ALTER TABLE users ALTER COLUMN email TYPE varchar(320);',
      'ALTER TABLE users ALTER COLUMN email TYPE character varying(255);',
    ),
  ]);
  expect('结论', analysis.migrations[0].verdict, VERDICTS.DATA_LOSS);
  expect('规则（只有数据代价账，没有 RP004 误报）', analysis.findings.map((f) => f.rule), ['RP006']);
  expect('结构比对未被跳过', analysis.migrations[0].skippedDiff, false);
  expect('退出码', exitCode, 0);
}

// ---------------------------------------------------------------
scene('没有 down：不可回滚，且不需要读任何 SQL 就能判');
{
  const { analysis, exitCode } = run([
    mig('0001_create_events', 'CREATE TABLE events (id bigint PRIMARY KEY);', null),
  ]);
  expect('结论', analysis.migrations[0].verdict, VERDICTS.IRREVERSIBLE);
  expect('规则', analysis.findings.map((f) => f.rule), ['RP001']);
  expect('退出码', exitCode, 1);
}

// ---------------------------------------------------------------
scene('down 多删一步 / 默认值凭记忆写：对象还在，但已经不是原来那个');
{
  const { analysis, exitCode } = run([
    // down 直接把改过名的列删掉，而不是改回去 → 少一列
    mig(
      '0001_rename_name',
      'ALTER TABLE users RENAME COLUMN nickname TO display_name;',
      'ALTER TABLE users DROP COLUMN display_name;',
    ),
    // down 把默认值改成另一个值 → 定义被改写
    mig(
      '0002_set_default',
      "ALTER TABLE users ALTER COLUMN email SET DEFAULT 'n/a';",
      "ALTER TABLE users ALTER COLUMN email SET DEFAULT 'unknown';",
    ),
  ]);
  expect('0001 结论', analysis.migrations[0].verdict, VERDICTS.IRREVERSIBLE);
  expect('0001 规则', analysis.migrations[0].findings.map((f) => f.rule), ['RP003']);
  expect('0002 结论', analysis.migrations[1].verdict, VERDICTS.IRREVERSIBLE);
  expect('0002 规则', analysis.migrations[1].findings.map((f) => f.rule), ['RP004']);
  assert.match(analysis.migrations[1].findings[0].message, /'unknown'/);
  note('改写报告写清了「从什么变成什么」');
  expect('退出码', exitCode, 1);
}

// ---------------------------------------------------------------
// 覆盖率断言：演示必须走遍每一条规则，否则「demo 通过」不代表工具能报出所有问题
const seen = new Set();
for (const [, findings] of demoFindings) for (const f of findings) seen.add(f.rule);
const all = [...RULES_BY_ID.keys()].sort();
assert.deepEqual([...seen].sort(), all, `演示未覆盖全部规则：缺 ${all.filter((r) => !seen.has(r)).join(', ')}`);
checks += 1;
console.log(`\n✓ 演示覆盖全部 ${all.length} 条规则：${all.join(' / ')}`);
console.log(`\n共 ${sceneNo} 个场景 · ${checks} 条断言全部通过`);
