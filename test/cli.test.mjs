import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'rollbackproof.mjs');

function run(args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

const REV = ['examples/fixtures/reversible/migrations', '--base', 'examples/fixtures/reversible/schema.sql'];
const RES = ['examples/fixtures/residual/migrations', '--base', 'examples/fixtures/residual/schema.sql'];

test('可回滚：退出码 0 且输出结论行', () => {
  const r = run(['check', ...REV]);
  assert.equal(r.code, 0);
  assert.match(r.out, /可回滚 2/);
  assert.match(r.out, /退出码：0/);
});

test('残留：退出码 1 且列出 RP002', () => {
  const r = run(['check', ...RES]);
  assert.equal(r.code, 1);
  assert.match(r.out, /RP002/);
  assert.match(r.out, /不可回滚 1/);
});

test('不可验证：退出码 3', () => {
  const r = run(['check', 'examples/fixtures/opaque/migrations']);
  assert.equal(r.code, 3);
  assert.match(r.out, /不可验证/);
});

test('--allow-unverified 把退出码 3 降为 0，但结论仍是不可验证', () => {
  const r = run(['check', 'examples/fixtures/opaque/migrations', '--allow-unverified']);
  assert.equal(r.code, 0);
  assert.match(r.out, /不可验证 1/);
});

test('数据代价默认不阻断，--fail-on-data-loss 才阻断', () => {
  const path = ['check', 'examples/fixtures/data-loss/migrations', '--base', 'examples/fixtures/data-loss/schema.sql'];
  assert.equal(run(path).code, 0);
  assert.equal(run([...path, '--fail-on-data-loss']).code, 1);
});

test('--format json 输出可解析且带 exitCode', () => {
  const r = run(['check', ...RES, '--format', 'json']);
  const json = JSON.parse(r.out);
  assert.equal(json.name, 'rollbackproof');
  assert.equal(json.exitCode, 1);
  assert.equal(json.migrations.length, 1);
  assert.equal(json.findings[0].rule, 'RP002');
  assert.equal(json.summary.IRREVERSIBLE, 1);
});

test('--ignore 生效并在报告里注明忽略条数', () => {
  const r = run(['check', ...RES, '--ignore', 'RP002']);
  assert.equal(r.code, 0);
  assert.match(r.out, /已忽略 1 条/);
});

test('--ignore 支持逗号分隔与重复传入', () => {
  const r = run(['check', ...RES, '--ignore', 'RP001,RP002', '--ignore', 'RP003']);
  assert.equal(r.code, 0);
});

test('--quiet 不打印报告', () => {
  const r = run(['check', ...REV, '--quiet']);
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});

test('rules 打印 8 条规则', () => {
  const r = run(['rules']);
  const lines = r.out.trim().split('\n');
  assert.equal(lines.length, 8);
  assert.ok(lines.every((l) => /^RP00\d\s{2}/.test(l)));
});

test('explain 打印触发条件与修法', () => {
  const r = run(['explain', 'rp002']);
  assert.equal(r.code, 0);
  assert.match(r.out, /RESIDUAL_OBJECT/);
  assert.match(r.out, /触发：/);
  assert.match(r.out, /修法：/);
});

test('未知规则 ID 退出码 2', () => {
  const r = run(['explain', 'RP999']);
  assert.equal(r.code, 2);
  assert.match(r.err, /未知规则/);
});

test('--version 输出 package.json 里的版本', () => {
  const r = run(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), '0.1.0');
});

test('无子命令退出码 2 并给出用法', () => {
  const r = run([]);
  assert.equal(r.code, 2);
  assert.match(r.err, /缺少子命令/);
});

test('路径不存在退出码 2', () => {
  const r = run(['check', 'no/such/dir']);
  assert.equal(r.code, 2);
  assert.match(r.err, /路径不存在/);
});

test('未知参数退出码 2', () => {
  const r = run(['check', ...REV, '--nope']);
  assert.equal(r.code, 2);
  assert.match(r.err, /未知参数/);
});

test('--format 非法值退出码 2', () => {
  const r = run(['check', ...REV, '--format', 'yaml']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--format/);
});

test('--ignore 未知规则退出码 2', () => {
  const r = run(['check', ...REV, '--ignore', 'RP999']);
  assert.equal(r.code, 2);
  assert.match(r.err, /未知规则/);
});

test('缺少 down 的迁移退出码 1', () => {
  const r = run(['check', 'examples/fixtures/missing-down/migrations']);
  assert.equal(r.code, 1);
  assert.match(r.out, /RP001/);
});

test('单文件 + 分段标记也能检查', () => {
  const r = run(['check', 'examples/fixtures/single-file/0001_single.sql', '--base', 'examples/fixtures/single-file/schema.sql']);
  assert.equal(r.code, 0);
  assert.match(r.out, /可回滚 1/);
});
