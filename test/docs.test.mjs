import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { RULES, VERDICTS, VERDICT_LABELS } from '../src/rules.mjs';
import { DIALECTS } from '../src/sql.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/** 取标题含 prefix 的小节正文行（到同级或更高级标题为止）。 */
function section(prefix) {
  const lines = README.split('\n');
  const start = lines.findIndex((l) => /^#{2,4}\s/.test(l) && l.includes(prefix));
  assert.notEqual(start, -1, `README 里找不到小节：${prefix}`);
  const level = (lines[start].match(/^#+/) || [''])[0].length;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const h = lines[i].match(/^(#+)\s/);
    if (h && h[1].length <= level) break;
    out.push(lines[i]);
  }
  return out;
}

/** 表格首列文本（去掉反引号与空白）。 */
function firstCell(line) {
  const m = line.match(/^\|\s*(.+?)\s*\|/);
  return m ? m[1].replace(/`/g, '').trim() : null;
}

test('README 规则表与 RULES 一一对应', () => {
  const doc = new Map();
  for (const line of README.split('\n')) {
    const m = line.match(/^\|\s*(RP\d{3})\s*\|\s*([A-Z_]+)\s*\|\s*(error|warn|info)\s*\|/);
    if (m) doc.set(m[1], { name: m[2], severity: m[3] });
  }
  assert.equal(doc.size, RULES.length, 'README 规则表行数与 RULES 不一致');
  for (const rule of RULES) {
    assert.deepEqual(doc.get(rule.id), { name: rule.name, severity: rule.severity }, rule.id);
  }
});

test('README 布局表覆盖全部布局', () => {
  const doc = new Set();
  for (const line of section('迁移文件布局')) {
    const cell = firstCell(line);
    if (cell && !cell.includes('布局') && !cell.startsWith('-')) doc.add(cell);
  }
  assert.deepEqual([...doc].sort(), ['dbmate', 'golang-migrate', 'goose', 'pair'].sort());
  // 反向确认：代码里的方言必须都出现在文档里，否则新增方言会静默漏文档
  for (const d of DIALECTS) assert.ok(doc.has(d), `布局表缺少 ${d}`);
});

test('README 结论表覆盖全部五种结论', () => {
  const doc = new Set();
  for (const line of section('结论与退出码')) {
    const cell = firstCell(line);
    if (!cell || /^[-:]+$/.test(cell) || /^[0-3]$/.test(cell)) continue;
    if (cell === '结论' || cell === '退出码' || cell === '含义') continue;
    doc.add(cell);
  }
  const labels = new Set(Object.values(VERDICT_LABELS));
  assert.equal(labels.size, 5, 'VERDICT_LABELS 应当有五个结论');
  assert.deepEqual([...doc].sort(), [...labels].sort());
});

test('README 退出码表覆盖 0–3 四个语义', () => {
  const codes = new Set();
  for (const line of README.split('\n')) {
    const m = line.match(/^\|\s*([0-3])\s*\|/);
    if (m) codes.add(Number(m[1]));
  }
  assert.deepEqual([...codes].sort(), [0, 1, 2, 3]);
});

test('README 声明了当前用例数与导出数（供 npm run sync 精确校验）', () => {
  assert.match(README, /当前用例\s*\*\*\d+\*\*/);
  assert.match(README, /当前公开导出\s*\*\*\d+\*\*/);
});

test('零依赖承诺与 package.json 一致', () => {
  assert.equal(PKG.dependencies, undefined);
  assert.equal(PKG.devDependencies, undefined);
  assert.ok(README.includes('零运行时依赖'));
  assert.ok(PKG.files.includes('README.md'));
  assert.ok(PKG.files.includes('ARCHITECTURE.md'));
  assert.ok(PKG.files.includes('LICENSE'));
});

/**
 * README 里的 ```console 块是 doctest：`$ ` 开头是命令，其后到下一个 `$ ` 之前是期望输出。
 * 这是「README 示例必须真跑一遍复制」这条纪律的自动化版本 —— 手写文档必然漂移。
 */
test('README 里每条示例命令的输出与实测逐行一致', () => {
  const blocks = [];
  const re = /```console\n([\s\S]*?)```/g;
  for (const m of README.matchAll(re)) blocks.push(m[1]);
  assert.ok(blocks.length >= 10, `console 代码块过少（${blocks.length}），对账形同虚设`);

  let checked = 0;
  for (const block of blocks) {
    const cases = [];
    let current = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('$ ')) {
        current = { cmd: line.slice(2).trim(), expected: [] };
        cases.push(current);
      } else if (current) {
        current.expected.push(line);
      } else if (line.trim() !== '') {
        assert.fail(`console 块在第一条命令前就有内容：${line}`);
      }
    }
    assert.ok(cases.length >= 1, 'console 块里没有以 `$ ` 开头的命令行');

    for (const c of cases) {
      const argv = c.cmd.split(/\s+/);
      assert.equal(argv[0], 'node', `示例命令必须以 node 开头：${c.cmd}`);
      const run = spawnSync(process.execPath, argv.slice(1), { cwd: ROOT, encoding: 'utf8' });
      const actual = run.stdout.split('\n').map((l) => l.trimEnd());
      const expected = c.expected.map((l) => l.trimEnd());
      // 去掉尾部空行（README 代码块末尾自然有一个换行）
      while (expected.length && expected[expected.length - 1] === '') expected.pop();
      while (actual.length && actual[actual.length - 1] === '') actual.pop();
      assert.deepEqual(actual, expected, `示例输出与实测不一致：${c.cmd}`);
      assert.equal(run.stderr, '', `示例命令向 stderr 输出了内容：${c.cmd}`);
      checked++;
    }
  }
  assert.ok(checked >= 10, `实际执行的示例命令过少（${checked}）`);
});

test('README 的 JSON 字段表与真实 payload 顶层键一致', () => {
  const doc = new Set();
  for (const line of section('JSON 输出')) {
    const cell = firstCell(line);
    if (cell && cell !== '字段' && /^[a-zA-Z]+$/.test(cell)) doc.add(cell);
  }
  const run = spawnSync(
    process.execPath,
    ['bin/rollbackproof.mjs', 'check', 'examples/fixtures/residual/migrations',
      '--base', 'examples/fixtures/residual/schema.sql', '--format', 'json'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  const payload = JSON.parse(run.stdout);
  assert.deepEqual([...doc].sort(), Object.keys(payload).sort());
});

test('README 里出现的规则码都已注册（不写不存在的东西）', () => {
  const known = new Set(RULES.map((r) => r.id));
  const seen = new Set([...README.matchAll(/RP\d{3}/g)].map((m) => m[0]));
  assert.ok(seen.size >= RULES.length, 'README 里引用的规则码过少');
  for (const id of seen) assert.ok(known.has(id), `README 提到了不存在的规则码 ${id}`);
});

test('README 不承诺未实现的子命令', () => {
  // 反向纪律：`rollbackproof rollback` 这种「整栈回滚」是刻意不做的（见 README 第 3 节），
  // 若有人误加进文档，这里会失败。
  assert.ok(!/rollbackproof\s+rollback\b/.test(README), 'README 承诺了不存在的 rollback 子命令');
  assert.equal(VERDICTS.REVERSIBLE, 'REVERSIBLE');
});
