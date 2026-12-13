import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeSequence } from '../src/analyze.mjs';
import { loadBase, loadTarget } from '../src/load.mjs';
import { RULES, RULES_BY_ID, SEVERITIES } from '../src/rules.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'examples', 'fixtures');

function collectRules() {
  const seen = new Map();
  for (const name of readdirSync(FIXTURES)) {
    const dir = join(FIXTURES, name, 'migrations');
    if (!existsSync(dir)) continue;
    const basePath = join(FIXTURES, name, 'schema.sql');
    const hasBase = existsSync(basePath);
    const { migrations } = loadTarget(dir);
    const base = loadBase(hasBase ? basePath : null);
    const result = analyzeSequence({ migrations, baseState: base.state, strict: hasBase });
    for (const f of result.findings) {
      if (!seen.has(f.rule)) seen.set(f.rule, `${name}/${f.message}`);
    }
  }
  return seen;
}

test('每条规则都至少被一个夹具触发（没有死规则）', () => {
  const seen = collectRules();
  const missing = RULES.filter((r) => !seen.has(r.id)).map((r) => r.id);
  assert.deepEqual(missing, [], `以下规则没有任何夹具能触发：${missing.join(', ')}`);
});

test('夹具产生的规则 ID 都在注册表里（没有拼错的规则名）', () => {
  for (const [rule, where] of collectRules()) {
    assert.ok(RULES_BY_ID.has(rule), `未注册的规则 ${rule}（来自 ${where}）`);
  }
});

test('规则 ID 连续且不重复', () => {
  const ids = RULES.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, ids.map((_, i) => `RP${String(i + 1).padStart(3, '0')}`));
});

test('每条规则的严重度合法，且触发/修法文案非空', () => {
  for (const r of RULES) {
    assert.ok(SEVERITIES.includes(r.severity), r.id);
    assert.ok(r.title.length > 0, r.id);
    assert.ok(r.triggers.length > 8, r.id);
    assert.ok(r.fix.length > 8, r.id);
    assert.match(r.name, /^[A-Z][A-Z_]+$/, r.id);
  }
});
