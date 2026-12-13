/**
 * SQL 词法 / 语句切分 / up-down 分段。
 *
 * 目标不是「解析 SQL」，而是**在不确定时明确弃权**：
 * 任何切分或分词失败都要能被上层识别为「这条语句没被理解」，而不是猜一个结果。
 */

const WORD_START = /[A-Za-z_\u00c0-\uffff]/;
const WORD_CHAR = /[A-Za-z0-9_$\u00c0-\uffff]/;
const DIGIT = /[0-9]/;

/**
 * @typedef {{type:'ident'|'string'|'number'|'punct', value:string, raw:string, line:number, start:number, quoted?:boolean, lower?:string}} Token
 */

/**
 * 词法分析。注释被丢弃，字符串保留原样（不做转义还原，避免二次解释）。
 * @param {string} sql
 * @returns {Token[]}
 */
export function tokenize(sql) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = sql.length;

  const push = (type, value, raw, start, extra = {}) => {
    tokens.push({ type, value, raw, line, start, ...extra });
  };

  while (i < n) {
    const c = sql[i];

    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') { i++; continue; }

    // 行注释
    if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // 块注释（PostgreSQL 允许嵌套）
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 0;
      while (i < n) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue; }
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--; i += 2;
          if (depth === 0) break;
          continue;
        }
        if (sql[i] === '\n') line++;
        i++;
      }
      continue;
    }

    // 单引号字符串，'' 表示转义
    if (c === "'") {
      const start = i;
      i++;
      let value = '';
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { value += "'"; i += 2; continue; }
          i++;
          break;
        }
        if (sql[i] === '\n') line++;
        value += sql[i];
        i++;
      }
      push('string', value, sql.slice(start, i), start);
      continue;
    }

    // 双引号标识符，"" 表示转义
    if (c === '"') {
      const start = i;
      i++;
      let value = '';
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { value += '"'; i += 2; continue; }
          i++;
          break;
        }
        if (sql[i] === '\n') line++;
        value += sql[i];
        i++;
      }
      push('ident', value, sql.slice(start, i), start, { quoted: true, lower: value.toLowerCase() });
      continue;
    }

    // 美元引用：$$ ... $$ 或 $tag$ ... $tag$
    if (c === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
      if (m) {
        const start = i;
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        if (close !== -1) {
          const body = sql.slice(i + tag.length, close);
          for (const ch of body) if (ch === '\n') line++;
          i = close + tag.length;
          push('string', body, sql.slice(start, i), start);
          continue;
        }
      }
      // 不是合法美元引用 → 当成普通符号
      push('punct', '$', '$', i);
      i++;
      continue;
    }

    if (WORD_START.test(c)) {
      const start = i;
      i++;
      while (i < n && WORD_CHAR.test(sql[i])) i++;
      const raw = sql.slice(start, i);
      push('ident', raw, raw, start, { quoted: false, lower: raw.toLowerCase() });
      continue;
    }

    if (DIGIT.test(c)) {
      const start = i;
      i++;
      while (i < n && /[0-9.]/.test(sql[i])) i++;
      if (sql[i] === 'e' || sql[i] === 'E') {
        i++;
        if (sql[i] === '+' || sql[i] === '-') i++;
        while (i < n && DIGIT.test(sql[i])) i++;
      }
      const raw = sql.slice(start, i);
      push('number', raw, raw, start);
      continue;
    }

    // 多字符运算符，其余一律单字符
    const two = sql.slice(i, i + 2);
    if (['::', ':=', '->', '>=', '<=', '<>', '!='].includes(two)) {
      push('punct', two, two, i);
      i += 2;
      continue;
    }
    push('punct', c, c, i);
    i++;
  }

  return tokens;
}

/**
 * 按顶层分号切分语句。括号内的分号不切（防御性；DDL 里罕见）。
 * @param {string} sql
 * @returns {{tokens:Token[], line:number, text:string}[]}
 */
export function splitStatements(sql) {
  const all = tokenize(sql);
  const out = [];
  let current = [];
  let depth = 0;

  for (const tok of all) {
    if (tok.type === 'punct' && tok.value === '(') depth++;
    if (tok.type === 'punct' && tok.value === ')') depth = Math.max(0, depth - 1);
    if (tok.type === 'punct' && tok.value === ';' && depth === 0) {
      if (current.length) out.push(makeStatement(current, sql));
      current = [];
      continue;
    }
    current.push(tok);
  }
  if (current.length) out.push(makeStatement(current, sql));
  return out;
}

function makeStatement(tokens, sql) {
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  return {
    tokens,
    line: first.line,
    text: sql.slice(first.start, last.start + last.raw.length).replace(/\s+/g, ' ').trim(),
  };
}

const SECTION_MARKER = /^[ \t]*--[ \t]*(?:\+[ \t]*(?:goose|migrate)[ \t]+(?:up|down)\b|migrate[ \t]*:[ \t]*(?:up|down)\b).*$/gim;

/**
 * 单文件分段标记支持的方言 —— 全项目唯一来源。
 * README 的「迁移文件布局」表由 scripts/check-rules-sync.mjs 与本表对账，
 * 新增一种标记只需在这里加一行（检测顺序即数组顺序，最后一项是兜底）。
 */
const DIALECT_PATTERNS = [
  ['goose', /\+goose/i],
  ['golang-migrate', /\+migrate/i],
  ['dbmate', /migrate\s*:/i],
];

export const DIALECTS = DIALECT_PATTERNS.map(([name]) => name);

/**
 * 识别单文件里的 up/down 分段。支持三种主流写法：
 *   -- +goose Up / -- +goose Down      （goose）
 *   -- +migrate Up / -- +migrate Down  （golang-migrate 单文件变体）
 *   -- migrate:up / -- migrate:down    （dbmate）
 *
 * 没有标记时：up = 全文，down = null（由上层报 RP001）。
 * @param {string} raw
 */
export function splitSections(raw) {
  const marks = [...raw.matchAll(SECTION_MARKER)];
  if (!marks.length) {
    return { dialect: null, up: raw, down: null };
  }
  const hit = DIALECT_PATTERNS.find(([, re]) => re.test(marks[0][0]));
  const dialect = hit ? hit[0] : DIALECTS[DIALECTS.length - 1];
  let up = '';
  let down = null;
  for (let idx = 0; idx < marks.length; idx++) {
    const m = marks[idx];
    const dir = /\bup\b/i.test(m[0]) ? 'up' : 'down';
    const bodyStart = m.index + m[0].length;
    const bodyEnd = idx + 1 < marks.length ? marks[idx + 1].index : raw.length;
    const body = raw.slice(bodyStart, bodyEnd);
    if (dir === 'up') up += body;
    else down = (down ?? '') + body;
  }
  return { dialect, up, down };
}
