#!/usr/bin/env node
/**
 * 对账的变异测试 —— 证明 `npm run sync` 不是形同虚设。
 *
 * 光有对账脚本不够：它可能因为正则失配、小节解析失败、字段名拼错而
 * **永远返回全绿**。这种「假绿灯」比没有对账更危险。
 *
 * 做法：对每个覆盖面，故意把文档或代码改坏一处，断言对账脚本**必须**报错。
 * 全部变异都被抓到，才说明 8 项对账真的在工作。
 *
 * 纪律：每个变异都在 try/finally 里还原原文件。中途崩溃也不会留下脏工作区。
 *
 * 用法：npm run mutate
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SYNC = join(root, 'scripts/check-rules-sync.mjs');

const MUTATIONS = [
  {
    what: 'README 规则表删掉一行（RP003）',
    file: 'README.md',
    apply: (s) => s.replace(/^\|\s*RP003\s*\|.*\n/m, ''),
    expect: 'README 规则表缺少 RP003',
  },
  {
    what: 'README 把 RP002 的严重度改成 warn',
    file: 'README.md',
    apply: (s) => s.replace(/^(\|\s*RP002\s*\|\s*RESIDUAL_OBJECT\s*\|\s*)error/m, '$1warn'),
    expect: 'RP002 严重度不一致',
  },
  {
    what: 'README 声明一个不存在的规则码 RP099',
    file: 'README.md',
    apply: (s) => s.replace(/^(\|\s*RP008\s*\|.*)$/m, '$1\n| RP099 | PHANTOM | error | 不存在的规则 |'),
    expect: 'README 写了代码里不存在的规则码 RP099',
  },
  {
    what: 'README 把用例数写成 999',
    file: 'README.md',
    apply: (s) => s.replace(/当前用例\s*\*\*\d+\*\*/, '当前用例 **999**'),
    expect: '用例数不一致',
  },
  {
    what: 'README 把公开导出数写成 1',
    file: 'README.md',
    apply: (s) => s.replace(/当前公开导出\s*\*\*\d+\*\*/, '当前公开导出 **1**'),
    expect: '导出数不一致',
  },
  {
    what: 'README 命令表删掉 explain 一行',
    file: 'README.md',
    apply: (s) => s.replace(/^\|\s*`explain`\s*\|.*\n/m, ''),
    expect: 'README 命令表缺少子命令 explain',
  },
  {
    what: 'README 布局表把 dbmate 写成 dbmatex',
    file: 'README.md',
    apply: (s) => s.replace(/^\|\s*`dbmate`\s*\|/m, '| `dbmatex` |'),
    expect: 'dbmatex',
  },
  {
    what: 'README 退出码表删掉 3 那一行',
    file: 'README.md',
    apply: (s) => s.replace(/^\|\s*3\s*\|.*\n/m, ''),
    expect: 'README 退出码表缺少 3',
  },
  {
    what: 'package.json 偷偷加一个运行时依赖',
    file: 'package.json',
    apply: (s) => {
      const pkg = JSON.parse(s);
      pkg.dependencies = { 'left-pad': '^1.0.0' };
      return JSON.stringify(pkg, null, 2);
    },
    expect: '运行时依赖',
  },
  {
    what: 'package.json 的 bin 指向不存在的文件',
    file: 'package.json',
    apply: (s) => {
      const pkg = JSON.parse(s);
      pkg.bin = { rollbackproof: 'bin/missing.mjs' };
      return JSON.stringify(pkg, null, 2);
    },
    expect: 'bin 指向的文件不存在',
  },
];

function runSync() {
  const r = spawnSync(process.execPath, [SYNC], { cwd: root, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

// 先确认基线是绿的，否则后面的「抓到变异」毫无意义
const baseline = runSync();
if (baseline.code !== 0) {
  console.log('✗ 基线对账就不通过，先修好再跑变异测试：');
  console.log(baseline.out.trimEnd());
  process.exitCode = 1;
  process.exit();
}

const failures = [];
for (const m of MUTATIONS) {
  const path = join(root, m.file);
  const original = readFileSync(path, 'utf8');
  const mutated = m.apply(original);
  if (mutated === original) {
    failures.push({ ...m, why: '变异没有生效（正则没匹配上）——这条覆盖面其实没被真正测到' });
    console.log(`✗ ${m.what}\n    → 变异未生效`);
    continue;
  }
  try {
    writeFileSync(path, mutated);
    const r = runSync();
    if (r.code === 0) {
      failures.push({ ...m, why: '对账仍然全绿（假绿灯）' });
      console.log(`✗ ${m.what}\n    → 对账没抓到，假绿灯`);
    } else if (!r.out.includes(m.expect)) {
      failures.push({ ...m, why: `报错内容不含「${m.expect}」` });
      console.log(`✗ ${m.what}\n    → 抓到了但报错不对：期望含「${m.expect}」`);
      console.log(`      实际：${r.out.trim().split('\n').slice(1, 3).join(' | ')}`);
    } else {
      console.log(`✓ ${m.what}`);
    }
  } finally {
    writeFileSync(path, original);
  }
}

// 还原后必须回到全绿，否则说明还原失败或脚本有副作用
const after = runSync();
if (after.code !== 0) {
  failures.push({ what: '还原后基线', why: '还原后对账不通过' });
  console.log('\n✗ 还原后基线不通过：');
  console.log(after.out.trimEnd());
}

console.log('');
if (failures.length === 0) {
  console.log(`✓ ${MUTATIONS.length} 个变异全部被抓到，且还原后基线恢复全绿`);
} else {
  console.log(`✗ ${failures.length} / ${MUTATIONS.length} 个变异未被正确处理`);
  for (const f of failures) console.log(`  · ${f.what}：${f.why}`);
  process.exitCode = 1;
}
