#!/usr/bin/env node
/**
 * 并发压测 —— 抓「偶发失败」。
 *
 * 为什么需要：单线程串行跑 100 遍全绿，不代表 4 路并发也全绿。
 * 这类工具的并发风险来自共享的可变状态（模块级缓存、原地修改的 state、
 * 复用同一个临时目录），它们只在交错执行时暴露。
 *
 * 判据：同一份输入，**任意一次运行的结论与退出码都必须完全一致**。
 * 只要有一轮不同，就是状态泄漏。
 *
 * 用法：npm run stress [-- --concurrency 8 --rounds 5]
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(root, 'bin/rollbackproof.mjs');

const CASES = [
  { name: 'reversible', args: ['examples/fixtures/reversible/migrations', '--base', 'examples/fixtures/reversible/schema.sql'], exit: 0 },
  { name: 'residual', args: ['examples/fixtures/residual/migrations', '--base', 'examples/fixtures/residual/schema.sql'], exit: 1 },
  { name: 'data-loss', args: ['examples/fixtures/data-loss/migrations', '--base', 'examples/fixtures/data-loss/schema.sql'], exit: 0 },
  { name: 'rewrite', args: ['examples/fixtures/rewrite/migrations', '--base', 'examples/fixtures/rewrite/schema.sql'], exit: 1 },
  { name: 'conflict', args: ['examples/fixtures/conflict/migrations', '--base', 'examples/fixtures/conflict/schema.sql'], exit: 1 },
  { name: 'missing-down', args: ['examples/fixtures/missing-down/migrations'], exit: 1 },
  { name: 'opaque', args: ['examples/fixtures/opaque/migrations'], exit: 3 },
  { name: 'no-base', args: ['examples/fixtures/no-base/migrations'], exit: 3 },
  { name: 'single-file', args: ['examples/fixtures/single-file/0001_single.sql', '--base', 'examples/fixtures/single-file/schema.sql'], exit: 0 },
];

function intFlag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  const v = i === -1 ? NaN : Number(process.argv[i + 1]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

const CONCURRENCY = intFlag('concurrency', 4);
const ROUNDS = intFlag('rounds', 3);

function runOne(c) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'check', ...c.args], { cwd: root });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ name: c.name, code, out, err }));
  });
}

/** 固定并发度的任务池：不一次性 spawn 全部，否则测的是进程调度不是工具。 */
async function pool(tasks, limit) {
  const results = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  });
  await Promise.all(workers);
  return results;
}

const runs = [];
for (let round = 1; round <= ROUNDS; round++) {
  const tasks = CASES.map((c) => () => runOne(c));
  const got = await pool(tasks, CONCURRENCY);
  runs.push(...got);
  const bad = got.filter((r, i) => r.code !== CASES[i].exit);
  console.log(
    `第 ${round} 轮：${got.length} 次运行 · 退出码符合预期 ${got.length - bad.length}/${got.length}` +
    (bad.length ? `  ✗ ${bad.map((b) => `${b.name}=${b.code}`).join(', ')}` : ''),
  );
}

// 逐用例比对所有轮次的输出，任何差异都算状态泄漏
const problems = [];
for (const c of CASES) {
  const seen = runs.filter((r) => r.name === c.name);
  const first = seen[0];
  for (const r of seen.slice(1)) {
    if (r.code !== first.code) {
      problems.push(`${c.name}：退出码不稳定（${first.code} vs ${r.code}）`);
    } else if (r.out !== first.out) {
      const a = first.out.split('\n');
      const b = r.out.split('\n');
      const at = a.findIndex((line, i) => line !== b[i]);
      problems.push(`${c.name}：输出不稳定（首个差异在第 ${at + 1} 行：${JSON.stringify(a[at])} vs ${JSON.stringify(b[at])}）`);
    }
    if (r.err !== '') problems.push(`${c.name}：stderr 非空（${r.err.split('\n')[0]}）`);
  }
  if (first.code !== c.exit) problems.push(`${c.name}：退出码 ${first.code}，期望 ${c.exit}`);
}

const total = runs.length;
console.log('');
if (problems.length === 0) {
  console.log(`✓ ${CONCURRENCY} 并发 × ${ROUNDS} 轮 = ${total} 次运行，结论与退出码全部一致`);
} else {
  console.log(`✗ ${problems.length} 个问题（${CONCURRENCY} 并发 × ${ROUNDS} 轮 = ${total} 次运行）`);
  for (const p of [...new Set(problems)]) console.log(`  · ${p}`);
  process.exitCode = 1;
}
