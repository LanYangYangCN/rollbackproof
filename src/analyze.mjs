/**
 * 验证编排：把迁移按顺序叠起来，每条 down 都对**它自己的起点状态**求逆。
 *
 * 为什么不是「每条迁移单独对着 base 验」：
 *   0002 改的是 0001 建的表，对着 base 验会整条跳过 → 全绿但什么都没验。
 *
 * 为什么不需要「整栈回滚」子命令：
 *   若每条 down 都把它自己的起点精确还原，那么逆序执行 down 就是一组互逆函数的复合，
 *   **数学上必然回到基线**。再跑一遍整栈只是把同一个结论重算一次——
 *   那种「永远通过」的模式正是本项目要消灭的虚假绿灯。
 *
 * 唯一会让模型失真的情况是出现未建模语句（RP005）或模型外对象（RP007），
 * 此时一律弃权：跳过残留比对，结论记为「不可验证」。
 */

import { cloneState, diffStates } from './model.mjs';
import { parseSql } from './load.mjs';
import { applyOps } from './apply.mjs';
import { RULES_BY_ID, VERDICTS } from './rules.mjs';
import { basename } from 'node:path';

const RESIDUAL_RULES = new Set(['RP001', 'RP002', 'RP003', 'RP004']);
const UNVERIFIED_RULES = new Set(['RP005', 'RP007']);
const KIND_LABELS = { table: '表', column: '列', index: '索引', constraint: '约束', enum: '枚举' };
const FIELD_LABELS = {
  type: '类型', notNull: '可空性', default: '默认值', unique: '唯一性',
  columns: '列清单', method: '索引方法', kind: '约束类型', values: '枚举值', table: '所属表',
};

function runSide(sql, file, side, state, origins, strict) {
  const findings = [];
  for (const stmt of parseSql(sql)) {
    if (stmt.notes.opaque) {
      findings.push({
        rule: 'RP005', side, file, line: stmt.line,
        message: `无法建模：${stmt.notes.opaque}（${truncate(stmt.text)}）`,
      });
      continue;
    }
    if (stmt.notes.data) {
      if (side === 'up') {
        findings.push({
          rule: 'RP006', side, file, line: stmt.line,
          message: `up 里有 ${stmt.notes.data}，数据变更不会随 down 回滚`,
          dataLoss: stmt.notes.data,
        });
      }
      continue;
    }
    const { events } = applyOps(state, stmt.ops, { side, file, strict, origins });
    for (const ev of events) findings.push({ ...ev, file, line: ev.line ?? stmt.line });
  }
  return findings;
}

/**
 * 顺序验证。
 * @param {{migrations:Array, baseState:object, strict?:boolean, ignore?:Set<string>}} input
 */
export function analyzeSequence({ migrations, baseState, strict = false, ignore = new Set() }) {
  const state = cloneState(baseState);
  const origins = new Map();
  const items = [];

  for (const migration of migrations) {
    const before = cloneState(state);
    const findings = [];

    findings.push(...runSide(migration.up.sql, migration.up.file, 'up', state, origins, strict));

    const downStatements = migration.down ? parseSql(migration.down.sql) : [];
    let skippedDiff = false;

    if (!migration.down || downStatements.length === 0) {
      findings.push({
        rule: 'RP001', side: 'down', file: migration.down?.file ?? migration.up.file, line: null,
        message: migration.down ? 'down 段只有注释，等于没有回滚' : '没有 down 迁移',
      });
    } else {
      const probe = cloneState(state);
      const downFindings = runSide(migration.down.sql, migration.down.file, 'down', probe, origins, strict);
      findings.push(...downFindings);
      // 模型可能失真时不比对：宁可说「不知道」，也不给一个假结论
      const unverified = findings.some((f) => UNVERIFIED_RULES.has(f.rule));
      if (unverified) {
        skippedDiff = true;
      } else {
        findings.push(...diffToFindings(diffStates(before, probe), origins));
      }
    }

    items.push({
      id: migration.id,
      verdict: verdictOf(findings, ignore),
      findings,
      skippedDiff,
      upFile: migration.up.file,
      downFile: migration.down?.file ?? null,
      ignored: countIgnored(findings, ignore),
    });
  }

  const findings = items.flatMap((m) => m.findings);
  return {
    migrations: items,
    findings,
    verdict: worstVerdict(items.map((m) => m.verdict)),
    skippedDiff: items.some((m) => m.skippedDiff),
    ignored: items.reduce((sum, m) => sum + m.ignored, 0),
  };
}

function diffToFindings(diff, origins) {
  const out = [];
  for (const e of diff.extra) {
    out.push({ rule: 'RP002', side: 'down', message: `down 之后${KIND_LABELS[e.kind]} ${objectName(e)} 仍然存在${originSuffix(e, origins)}`, object: e });
  }
  for (const e of diff.missing) {
    out.push({ rule: 'RP003', side: 'down', message: `down 之后缺少${KIND_LABELS[e.kind]} ${objectName(e)}`, object: e });
  }
  for (const e of diff.altered) {
    out.push({ rule: 'RP004', side: 'down', message: describeAlteration(e), object: e });
  }
  return out;
}

export function objectName(e) {
  if (e.kind === 'table' || e.kind === 'enum') return e.name;
  if (e.kind === 'index') return e.name;
  return `${e.table}.${e.name}`;
}

function originSuffix(e, origins) {
  const key = e.kind === 'column' || e.kind === 'constraint' ? `${e.kind}:${e.table}.${e.name}` : `${e.kind}:${e.name}`;
  const origin = origins.get(key);
  if (!origin) return '';
  return `（由 ${basename(origin.file)} 第 ${origin.line} 行创建）`;
}

function describeAlteration(e) {
  const field = FIELD_LABELS[e.field] ?? e.field;
  const target = e.kind === 'enum'
    ? `枚举 ${e.name}`
    : e.kind === 'table'
      ? `表 ${e.name}`
      : `${KIND_LABELS[e.kind]} ${objectName(e)}`;
  if (e.field === 'notNull') {
    return `${target} 的可空性从「${e.before ? 'NOT NULL' : '可空'}」变成「${e.after ? 'NOT NULL' : '可空'}」`;
  }
  if (e.field === 'default') {
    return `${target} 的默认值从 ${fmt(e.before)} 变成 ${fmt(e.after)}`;
  }
  if (e.field === 'unique') {
    return `${target} 的唯一性从「${e.before ? '唯一' : '非唯一'}」变成「${e.after ? '唯一' : '非唯一'}」`;
  }
  return `${target} 的${field}从 ${fmt(e.before)} 变成 ${fmt(e.after)}`;
}

function fmt(v) {
  if (v === null || v === undefined) return '无';
  if (Array.isArray(v)) return `[${v.join(', ')}]`;
  return String(v);
}

export function verdictOf(findings, ignore = new Set()) {
  const active = findings.filter((f) => !ignore.has(f.rule));
  const has = (rule) => active.some((f) => f.rule === rule);
  if (has('RP008')) return VERDICTS.BROKEN;
  for (const rule of RESIDUAL_RULES) if (has(rule)) return VERDICTS.IRREVERSIBLE;
  for (const rule of UNVERIFIED_RULES) if (has(rule)) return VERDICTS.UNVERIFIABLE;
  if (has('RP006')) return VERDICTS.DATA_LOSS;
  return VERDICTS.REVERSIBLE;
}

export function countIgnored(findings, ignore) {
  if (!ignore || !ignore.size) return 0;
  return findings.filter((f) => ignore.has(f.rule)).length;
}

export function severityOf(finding, { failOnDataLoss = false } = {}) {
  if (finding.rule === 'RP006' && failOnDataLoss) return 'error';
  return RULES_BY_ID.get(finding.rule)?.severity ?? 'info';
}

/**
 * 退出码：确定的错优先；其次是「证据不足」；两者都没有才是 0。
 * --ignore 只影响判定，不隐藏问题（报告里会写明忽略了几条）。
 */
export function exitCodeOf(findings, { ignore = new Set(), allowUnverified = false, failOnDataLoss = false } = {}) {
  const active = findings.filter((f) => !ignore.has(f.rule));
  if (active.some((f) => severityOf(f, { failOnDataLoss }) === 'error')) return 1;
  if (active.some((f) => UNVERIFIED_RULES.has(f.rule)) && !allowUnverified) return 3;
  return 0;
}

function worstVerdict(verdicts) {
  const order = ['BROKEN', 'IRREVERSIBLE', 'UNVERIFIABLE', 'DATA_LOSS', 'REVERSIBLE'];
  if (!verdicts.length) return VERDICTS.REVERSIBLE;
  return [...verdicts].sort((a, b) => order.indexOf(a) - order.indexOf(b))[0];
}

function truncate(text, max = 64) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
