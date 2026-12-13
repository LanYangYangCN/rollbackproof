/** 输出层：text 给人看，json 给 CI 看。两种格式的结论必须来自同一份 result。 */

import { basename } from 'node:path';
import { RULES_BY_ID, VERDICTS, VERDICT_LABELS } from './rules.mjs';

const SYMBOL = {
  [VERDICTS.REVERSIBLE]: '✓',
  [VERDICTS.DATA_LOSS]: '~',
  [VERDICTS.IRREVERSIBLE]: '✗',
  [VERDICTS.BROKEN]: '✗',
  [VERDICTS.UNVERIFIABLE]: '?',
};

export function formatText(result) {
  const lines = [];
  lines.push(`rollbackproof ${result.version} · 回滚可逆性检查`);
  lines.push(`目标：${result.target}   基线：${result.base ?? '空'}   迁移：${result.migrations.length} 个`);
  lines.push('');

  for (const m of result.migrations) {
    const note = m.skippedDiff ? '（已跳过结构比对）' : '';
    lines.push(`${SYMBOL[m.verdict]} ${pad(m.id, 26)} ${VERDICT_LABELS[m.verdict]}${note}`);
    for (const f of m.findings) lines.push(findingLine(f));
  }

  lines.push('');
  lines.push(summaryLine(result));
  lines.push(`退出码：${result.exitCode}${exitReason(result)}`);
  return `${lines.join('\n')}\n`;
}

function findingLine(f) {
  const where = f.line ? `  [${basename(f.file)}:${f.line}]` : '';
  return `    ${f.rule}  ${f.message}${where}`;
}

function pad(s, n) {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function summaryLine(result) {
  const c = countVerdicts(result);
  const parts = [
    `可回滚 ${c[VERDICTS.REVERSIBLE]}`,
    `有数据代价 ${c[VERDICTS.DATA_LOSS]}`,
    `不可回滚 ${c[VERDICTS.IRREVERSIBLE]}`,
    `跑不通 ${c[VERDICTS.BROKEN]}`,
    `不可验证 ${c[VERDICTS.UNVERIFIABLE]}`,
  ];
  const ignored = result.ignored ? `   （--ignore 已忽略 ${result.ignored} 条）` : '';
  return `结论：${parts.join(' · ')}${ignored}`;
}

function exitReason(result) {
  if (result.exitCode === 0) return '';
  if (result.exitCode === 3) return '（证据不足：存在未验证的语句或对象）';
  const errors = result.findings.filter((f) => RULES_BY_ID.get(f.rule)?.severity === 'error').length;
  return errors ? `（发现 ${errors} 个错误）` : '（--fail-on-data-loss 生效）';
}

export function countVerdicts(result) {
  const counts = Object.fromEntries(Object.values(VERDICTS).map((v) => [v, 0]));
  for (const m of result.migrations) counts[m.verdict] += 1;
  return counts;
}

export function formatJson(result) {
  return `${JSON.stringify(result, null, 2)}\n`;
}

/** 规则表：与 README 表格、代码 RULES 三方对账。 */
export function formatRules(rules) {
  const lines = [];
  for (const r of rules) {
    lines.push(`${r.id}  ${r.name.padEnd(16)} ${r.severity.padEnd(5)} ${r.title}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatExplain(rule) {
  return [
    `${rule.id} · ${rule.name} · ${rule.severity}`,
    `标题：${rule.title}`,
    `触发：${rule.triggers}`,
    `修法：${rule.fix}`,
  ].join('\n') + '\n';
}
