import test from 'node:test';
import assert from 'node:assert/strict';

import { canonicalType, parseStatement } from '../src/parse.mjs';
import { tokenize } from '../src/sql.mjs';

const parse = (sql) => parseStatement(tokenize(sql));

test('CREATE TABLE 解析列、主键与默认值', () => {
  const { ops } = parse('CREATE TABLE users (id bigint NOT NULL PRIMARY KEY, email text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())');
  assert.equal(ops.length, 1);
  const op = ops[0];
  assert.equal(op.kind, 'create_table');
  assert.equal(op.name, 'users');
  assert.equal(op.columns.id.type, 'bigint');
  assert.equal(op.columns.id.notNull, true);
  assert.equal(op.columns.email.type, 'text');
  assert.equal(op.columns.created_at.default, 'now()');
  assert.ok(op.constraints.users_pkey, '行内主键要补出 PG 的默认约束名');
  assert.deepEqual(op.constraints.users_pkey.columns, ['id']);
});

test('参数化类型不会被逗号切碎', () => {
  const { ops } = parse('CREATE TABLE t (price numeric(10, 2) NOT NULL, ratio double precision)');
  assert.equal(ops[0].columns.price.type, 'numeric(10,2)');
  assert.equal(ops[0].columns.ratio.type, 'double precision');
});

test('GENERATED AS IDENTITY 之后的主键仍然被识别', () => {
  const { ops } = parse('CREATE TABLE t (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text)');
  assert.equal(ops[0].columns.id.type, 'bigint');
  assert.ok(ops[0].constraints.t_pkey);
});

test('表级命名约束按原名收录', () => {
  const { ops } = parse('CREATE TABLE t (a int, b int, CONSTRAINT t_ab_key UNIQUE (a, b))');
  assert.deepEqual(ops[0].constraints.t_ab_key.columns, ['a', 'b']);
  assert.equal(ops[0].constraints.t_ab_key.kind, 'unique');
});

test('CREATE TABLE IF NOT EXISTS 记录标志位', () => {
  const { ops } = parse('CREATE TABLE IF NOT EXISTS t (a int)');
  assert.equal(ops[0].ifNotExists, true);
});

test('ALTER TABLE 多个动作拆成多个 op', () => {
  const { ops } = parse('ALTER TABLE t ADD COLUMN a int, DROP COLUMN b');
  assert.equal(ops.length, 2);
  assert.equal(ops[0].kind, 'add_column');
  assert.equal(ops[1].kind, 'drop_column');
});

test('ALTER COLUMN TYPE 与 SET DATA TYPE 等价', () => {
  assert.equal(parse('ALTER TABLE t ALTER COLUMN a TYPE varchar(255)').ops[0].type, 'character varying(255)');
  assert.equal(parse('ALTER TABLE t ALTER COLUMN a SET DATA TYPE text').ops[0].type, 'text');
});

test('ALTER COLUMN SET DEFAULT 不会被误判为不支持', () => {
  const { ops, notes } = parse("ALTER TABLE users ALTER COLUMN email SET DEFAULT 'n/a'");
  assert.equal(notes.opaque, undefined);
  assert.equal(ops[0].kind, 'set_default');
  assert.equal(ops[0].value, "'n/a'");
});

test('ALTER COLUMN DROP NOT NULL / DROP DEFAULT', () => {
  assert.equal(parse('ALTER TABLE t ALTER COLUMN a DROP NOT NULL').ops[0].kind, 'drop_not_null');
  assert.equal(parse('ALTER TABLE t ALTER COLUMN a DROP DEFAULT').ops[0].kind, 'drop_default');
});

test('RENAME COLUMN / RENAME TO', () => {
  assert.equal(parse('ALTER TABLE t RENAME COLUMN a TO b').ops[0].kind, 'rename_column');
  assert.equal(parse('ALTER TABLE t RENAME TO t2').ops[0].kind, 'rename_table');
});

test('ALTER TABLE 表级噪音动作不产生 op 也不算 opaque', () => {
  const { ops, notes } = parse('ALTER TABLE t ENABLE ROW LEVEL SECURITY');
  assert.equal(ops.length, 0);
  assert.equal(notes.opaque, undefined);
});

test('分区/继承动作显式弃权', () => {
  assert.match(parse('ALTER TABLE t ATTACH PARTITION p FOR VALUES IN (1)').notes.opaque, /分区/);
});

test('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS', () => {
  const { ops } = parse('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx ON users (lower(email)) WHERE deleted_at IS NULL');
  const op = ops[0];
  assert.equal(op.unique, true);
  assert.equal(op.concurrently, true);
  assert.equal(op.ifNotExists, true);
  assert.deepEqual(op.columns, ['lower(email)']);
});

test('DROP TABLE 多个名字展开成多个 op', () => {
  const { ops } = parse('DROP TABLE IF EXISTS a, b CASCADE');
  assert.deepEqual(ops.map((o) => o.name), ['a', 'b']);
  assert.equal(ops[0].ifExists, true);
});

test('CREATE TYPE AS ENUM 与 ALTER TYPE ADD VALUE', () => {
  assert.deepEqual(parse("CREATE TYPE status AS ENUM ('a', 'b')").ops[0].values, ['a', 'b']);
  const add = parse("ALTER TYPE status ADD VALUE IF NOT EXISTS 'c'").ops[0];
  assert.equal(add.kind, 'add_enum_value');
  assert.equal(add.value, 'c');
  assert.equal(add.ifNotExists, true);
});

test('不建模的对象一律 opaque，不猜', () => {
  for (const sql of [
    'CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql',
    'CREATE VIEW v AS SELECT 1',
    'DO $$ BEGIN END $$',
    'DROP FUNCTION f()',
    'ALTER TYPE t RENAME TO t2',
  ]) {
    assert.ok(parse(sql).notes.opaque, sql);
  }
});

test('会话与权限语句是噪音，不产生 op 也不 opaque', () => {
  for (const sql of ['SET lock_timeout = 1000', 'BEGIN', 'COMMIT', 'GRANT SELECT ON t TO u', 'COMMENT ON TABLE t IS \'x\'']) {
    const r = parse(sql);
    assert.equal(r.ops.length, 0, sql);
    assert.equal(r.notes.opaque, undefined, sql);
  }
});

test('DML 被标记为数据变更，TRUNCATE 额外标记销毁', () => {
  assert.equal(parse('UPDATE users SET a = 1').notes.data, 'UPDATE');
  const t = parse('TRUNCATE users');
  assert.equal(t.notes.data, 'TRUNCATE');
  assert.equal(t.notes.dataDestructive, true);
});

test('类型同义词归一化', () => {
  assert.equal(canonicalType('varchar(255)'), 'character varying(255)');
  assert.equal(canonicalType('character varying(255)'), 'character varying(255)');
  assert.equal(canonicalType('INT'), 'integer');
  assert.equal(canonicalType('timestamptz'), 'timestamp with time zone');
  assert.equal(canonicalType('timestamp'), 'timestamp without time zone');
  assert.equal(canonicalType('decimal(10,2)'), 'numeric(10,2)');
  assert.equal(canonicalType('text[]'), 'text[]');
});

test('限定名归一：public 前缀被去掉，其它 schema 保留', () => {
  assert.equal(parse('CREATE TABLE public.users (a int)').ops[0].name, 'users');
  assert.equal(parse('CREATE TABLE audit.logs (a int)').ops[0].name, 'audit.logs');
});
