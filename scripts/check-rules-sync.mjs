#!/usr/bin/env node
// 文档 ↔ 实现自动对账（8 项）
//
// 纪律（家族 Day 12/13/15/18 的教训）：
//   1. **只有一个问题列表**。分「硬失败 / 软问题」的后果是：错误查得出但看不见，脚本还报全绿。
//   2. 解析代码侧事实要抓**整条语句**，不能只挑一个裸字面量。
//   3. 用例数必须**实跑**（`node --test` 的 TAP 输出），静态数 `test(` 会漏。
//   4. 文档侧解析必须**按小节限定**：布局表和命令表都是 `| `x` |` 形态，
//      全局扫会把布局名当成子命令（originproof 实际踩到，5 项假失败）。
//   5. 覆盖面逐项独立检查：导出数 / 退出码 / 布局 / 命令，别假设"上一个项目做过"。
//
// 用法：npm run sync

import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const fail = (msg) => problems.push(msg);

function read(rel) {
  const p = join(root, rel);
  if (!existsSync(p)) {
    fail(`缺少文件：${rel}`);
    return '';
  }
  return readFileSync(p, 'utf8');
}

const readme = read('README.md');
const rulesSrc = read('src/rules.mjs');
const cliSrc = read('src/cli.mjs');
const analyzeSrc = read('src/analyze.mjs');
const pkg = JSON.parse(read('package.json'));

/** README 某小节的正文行（到同级或更高级标题为止）。 */
function docSection(prefix) {
  const lines = readme.split('\n');
  const start = lines.findIndex((l) => /^#{2,4}\s/.test(l) && l.includes(prefix));
  if (start === -1) {
    fail(`README 里找不到小节：${prefix}`);
    return [];
  }
  const level = (lines[start].match(/^#+/) || [''])[0].length;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const h = lines[i].match(/^(#+)\s/);
    if (h && h[1].length <= level) break;
    out.push(lines[i]);
  }
  return out;
}

const firstCell = (line) => {
  const m = line.match(/^\|\s*(.+?)\s*\|/);
  return m ? m[1].replace(/`/g, '').trim() : null;
};

// ---------------------------------------------------------------
// 1. 规则码：README 表格 ↔ RULES（id / name / severity 三元组）
// ---------------------------------------------------------------
const codeRules = new Map();
for (const m of rulesSrc.matchAll(
  /\{\s*id:\s*'(RP\d{3})',\s*name:\s*'([A-Z_]+)',\s*severity:\s*'(error|warn|info)'/g,
)) {
  codeRules.set(m[1], { name: m[2], severity: m[3] });
}
if (codeRules.size === 0) fail('无法从 src/rules.mjs 解析出任何规则（正则失配 = 对账形同虚设）');

const docRules = new Map();
for (const line of readme.split('\n')) {
  const m = line.match(/^\|\s*(RP\d{3})\s*\|\s*([A-Z_]+)\s*\|\s*(error|warn|info)\s*\|/);
  if (m) docRules.set(m[1], { name: m[2], severity: m[3] });
}
for (const [id, rule] of codeRules) {
  const doc = docRules.get(id);
  if (!doc) fail(`README 规则表缺少 ${id}`);
  else if (doc.name !== rule.name) fail(`${id} 名称不一致：README=${doc.name} 代码=${rule.name}`);
  else if (doc.severity !== rule.severity) fail(`${id} 严重度不一致：README=${doc.severity} 代码=${rule.severity}`);
}
for (const id of docRules.keys()) {
  if (!codeRules.has(id)) fail(`README 写了代码里不存在的规则码 ${id}`);
}

// ---------------------------------------------------------------
// 2. 子命令：README 命令表 ↔ cli 分派
// ---------------------------------------------------------------
const codeCommands = new Set();
// 同时抓 `command === 'x'` 与 `command !== 'x'`：后者是"其余分支"的写法，
// 只认 === 会把 check 漏掉（它只以 !== 形式出现）。
for (const m of cliSrc.matchAll(/command\s*[!=]==\s*'([a-z-]+)'/g)) codeCommands.add(m[1]);
for (const m of cliSrc.matchAll(/\[((?:\s*'[a-z-]+'\s*,?)+)\s*\]\.includes\(\s*command\s*\)/g)) {
  for (const s of m[1].matchAll(/'([a-z-]+)'/g)) codeCommands.add(s[1]);
}
if (codeCommands.size < 3) fail('从 src/cli.mjs 解析出的子命令过少，正则可能失配');

const docCommands = new Set();
for (const line of docSection('命令')) {
  const cell = firstCell(line);
  if (cell && /^[a-z][a-z-]*$/.test(cell)) docCommands.add(cell);
}
if (docCommands.size === 0) fail('README 命令小节里找不到命令表');
for (const c of codeCommands) if (!docCommands.has(c)) fail(`README 命令表缺少子命令 ${c}`);
for (const c of docCommands) if (!codeCommands.has(c)) fail(`README 命令表写了不存在的子命令 ${c}`);

// ---------------------------------------------------------------
// 3. 用例数：实跑 TAP，不信静态计数
// ---------------------------------------------------------------
const t = spawnSync('node', ['--test'], { cwd: root, encoding: 'utf8', timeout: 300_000 });
const tests = Number((t.stdout.match(/^# tests (\d+)/m) || [])[1]);
const failures = Number((t.stdout.match(/^# fail (\d+)/m) || [])[1]);
if (!Number.isFinite(tests) || tests === 0) fail('无法实跑统计用例数');
if (failures !== 0) fail(`测试未全绿：fail=${failures}`);

const docTests = Number((readme.match(/当前用例\s*\*\*(\d+)\*\*/) || [])[1]);
if (!Number.isFinite(docTests)) fail('README 里找不到「当前用例 **N**」');
else if (docTests !== tests) fail(`用例数不一致：README=${docTests} 实跑=${tests}`);

// ---------------------------------------------------------------
// 4. 公开导出数
// ---------------------------------------------------------------
const mod = await import('../src/index.mjs');
const exportsCount = Object.keys(mod).length;
const docExports = Number((readme.match(/当前公开导出\s*\*\*(\d+)\*\*/) || [])[1]);
if (!Number.isFinite(docExports)) fail('README 里找不到「当前公开导出 **N**」');
else if (docExports !== exportsCount) fail(`导出数不一致：README=${docExports} 实际=${exportsCount}`);

// ---------------------------------------------------------------
// 5. 退出码：cli 里赋的值 + exitCodeOf 的返回值 ↔ README 表
// ---------------------------------------------------------------
const codeExit = new Set();
for (const m of cliSrc.matchAll(/process\.exitCode\s*=\s*([^;]+);/g)) {
  for (const n of m[1].match(/\b([0-3])\b/g) || []) codeExit.add(Number(n));
}
// 真正的门禁语义在 exitCodeOf 里（cli 只转发 `exitCode` 变量，抓不到字面量），
// 只截这一个函数，避免把文件里别的 0–3 数字收进来。
const gateBody = (() => {
  const i = analyzeSrc.indexOf('export function exitCodeOf');
  if (i === -1) return '';
  const end = analyzeSrc.indexOf('\n}\n', i);
  return end === -1 ? analyzeSrc.slice(i) : analyzeSrc.slice(i, end);
})();
if (!gateBody) fail('在 src/analyze.mjs 里找不到 exitCodeOf（退出码契约的唯一来源）');
for (const m of gateBody.matchAll(/\breturn\s+([^;]+);/g)) {
  for (const n of m[1].match(/\b([0-3])\b/g) || []) codeExit.add(Number(n));
}
// EXIT_CODES 枚举本身也要在 README 表里
const enumExit = new Set();
for (const m of rulesSrc.matchAll(/EXIT_CODES\s*=\s*\{([^}]+)\}/gs)) {
  for (const n of m[1].match(/:\s*([0-3])\b/g) || []) enumExit.add(Number(n.replace(/\D/g, '')));
}
for (const n of enumExit) if (!codeExit.has(n)) codeExit.add(n);
if (codeExit.size < 3) fail('解析出的退出码过少，解析可能失效');

const docExit = new Set();
for (const line of readme.split('\n')) {
  const m = line.match(/^\|\s*([0-3])\s*\|/);
  if (m) docExit.add(Number(m[1]));
}
for (const n of codeExit) if (!docExit.has(n)) fail(`README 退出码表缺少 ${n}`);
for (const n of docExit) if (!codeExit.has(n)) fail(`README 退出码表写了代码里不用的 ${n}`);

// ---------------------------------------------------------------
// 6. 迁移文件布局表 ↔ DIALECTS + 'pair'
// ---------------------------------------------------------------
const { DIALECTS } = await import('../src/sql.mjs');
const expectLayouts = new Set(['pair', ...DIALECTS]);
const docLayouts = new Set();
for (const line of docSection('迁移文件布局')) {
  const cell = firstCell(line);
  if (cell && /^[a-z][a-z-]*$/.test(cell)) docLayouts.add(cell);
}
if (docLayouts.size === 0) fail('README 布局小节里找不到布局表');
for (const d of expectLayouts) if (!docLayouts.has(d)) fail(`README 布局表缺少 ${d}`);
for (const d of docLayouts) if (!expectLayouts.has(d)) fail(`README 布局表写了不存在的 ${d}`);

// ---------------------------------------------------------------
// 7. 零运行时依赖
// ---------------------------------------------------------------
const deps = Object.keys(pkg.dependencies || {});
if (deps.length > 0) fail(`package.json 出现了运行时依赖：${deps.join(', ')}`);
if (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0) {
  fail('devDependencies 必须为空（零依赖承诺）');
}

// ---------------------------------------------------------------
// 8. bin 入口
// ---------------------------------------------------------------
const binPath = pkg.bin && pkg.bin.rollbackproof;
if (!binPath) fail('package.json 缺少 bin.rollbackproof');
else {
  const p = join(root, binPath);
  if (!existsSync(p)) fail(`bin 指向的文件不存在：${binPath}`);
  else {
    const src = readFileSync(p, 'utf8');
    if (!src.startsWith('#!/usr/bin/env node')) fail('bin 缺少 shebang');
    if (!/main\s*\(/.test(src)) fail('bin 没有调用 main()');
  }
}

// ---------------------------------------------------------------
const summary = `规则 ${codeRules.size} · 子命令 ${codeCommands.size} · 用例 ${tests} · 导出 ${exportsCount} · 退出码 ${[...codeExit].sort().join('/')} · 布局 ${docLayouts.size}`;

if (problems.length === 0) {
  console.log(`✓ 8 项对账全部一致（${summary}）`);
} else {
  console.log(`✗ ${problems.length} 项不一致（${summary}）`);
  for (const p of problems) console.log(`  · ${p}`);
  process.exitCode = 1;
}
