import test from 'node:test';
import assert from 'node:assert/strict';

import { splitSections, splitStatements, tokenize } from '../src/sql.mjs';

const texts = (sql) => splitStatements(sql).map((s) => s.text);

test('按分号切分多条语句', () => {
  assert.equal(texts('SELECT 1; SELECT 2;').length, 2);
});

test('字符串里的分号不切', () => {
  const out = texts("INSERT INTO t VALUES ('a;b'); SELECT 1;");
  assert.equal(out.length, 2);
  assert.match(out[0], /a;b/);
});

test('美元引用里的分号不切', () => {
  const sql = 'CREATE FUNCTION f() RETURNS int AS $$ BEGIN; RETURN 1; END; $$ LANGUAGE plpgsql;';
  assert.equal(texts(sql).length, 1);
});

test('带标签的美元引用同样生效', () => {
  const sql = 'DO $body$ BEGIN; PERFORM 1; END; $body$;';
  assert.equal(texts(sql).length, 1);
});

test('嵌套块注释被完整跳过', () => {
  const sql = '/* 外层 /* 内层 */ 仍在注释 */ SELECT 1;';
  assert.deepEqual(texts(sql), ['SELECT 1']);
});

test('行注释不产生语句', () => {
  assert.equal(texts('-- 只有注释\n-- 还是注释\n').length, 0);
});

test('语句行号取首 token 所在行', () => {
  const stmts = splitStatements('-- c\nSELECT 1;\n\nSELECT 2;');
  assert.deepEqual(stmts.map((s) => s.line), [2, 4]);
});

test('括号内的分号不切分', () => {
  assert.equal(texts('CREATE TABLE t (a int, b int);').length, 1);
});

test('引号标识符保留大小写，未引用的转小写', () => {
  const tokens = tokenize('SELECT "MixedCase", PlainCase FROM t');
  const idents = tokens.filter((t) => t.type === 'ident');
  assert.equal(idents[1].value, 'MixedCase');
  assert.equal(idents[1].quoted, true);
  assert.equal(idents[2].value, 'PlainCase');
  assert.equal(idents[2].lower, 'plaincase');
  assert.equal(idents[2].quoted, false);
});

test('未闭合的美元符号退化为普通符号而不是吞掉全文', () => {
  // `$1` 是位置参数：应被切成 `$` 与 `1`，而不是被当成美元引用吞掉后面所有内容
  const tokens = tokenize('SELECT $1');
  assert.equal(tokens.length, 3);
  assert.equal(tokens[1].value, '$');
  assert.ok(tokens.every((t) => t.type !== 'string'));
});

test('goose 分段', () => {
  const { dialect, up, down } = splitSections('-- +goose Up\nCREATE TABLE t (a int);\n-- +goose Down\nDROP TABLE t;\n');
  assert.equal(dialect, 'goose');
  assert.match(up, /CREATE TABLE/);
  assert.match(down, /DROP TABLE/);
});

test('golang-migrate 单文件分段', () => {
  const { dialect, up, down } = splitSections('-- +migrate Up\nALTER TABLE t ADD COLUMN a int;\n-- +migrate Down\nALTER TABLE t DROP COLUMN a;');
  assert.equal(dialect, 'golang-migrate');
  assert.match(up, /ADD COLUMN/);
  assert.match(down, /DROP COLUMN/);
});

test('dbmate 分段', () => {
  const { dialect, down } = splitSections('-- migrate:up\nCREATE INDEX i ON t (a);\n-- migrate:down\nDROP INDEX i;');
  assert.equal(dialect, 'dbmate');
  assert.match(down, /DROP INDEX/);
});

test('没有分段标记时 up 为全文、down 为 null', () => {
  const { dialect, up, down } = splitSections('CREATE TABLE t (a int);');
  assert.equal(dialect, null);
  assert.match(up, /CREATE TABLE/);
  assert.equal(down, null);
});

test('只有 up 标记时 down 为 null', () => {
  const { down } = splitSections('-- +goose Up\nCREATE TABLE t (a int);');
  assert.equal(down, null);
});
