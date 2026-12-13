/**
 * 语句 → 操作（op）。只认一个**保守子集**：
 * 认不出来的一律抛 ParseFail，上层降级为 opaque（RP005 弃权），绝不猜。
 *
 * 为什么不用正则：`ALTER TABLE ... ADD COLUMN a numeric(10, 2) NOT NULL DEFAULT 0`
 * 里既有逗号又有括号，正则一遇到参数化类型就会把类型切碎。
 */

import { ParseFail } from './errors.mjs';

const TYPE_STOP = new Set([
  'not', 'null', 'default', 'primary', 'unique', 'references', 'check',
  'generated', 'collate', 'constraint',
]);

const NOISE_KEYWORDS = new Set([
  'set', 'reset', 'begin', 'commit', 'rollback', 'start', 'savepoint', 'release',
  'select', 'analyze', 'analyse', 'vacuum', 'refresh', 'notify', 'listen', 'unlisten',
  'grant', 'revoke', 'comment', 'lock',
]);

const DATA_KEYWORDS = new Set(['insert', 'update', 'delete', 'truncate', 'copy', 'merge']);

class Cursor {
  constructor(tokens) { this.tokens = tokens; this.i = 0; }
  get cur() { return this.tokens[this.i]; }
  peek(k = 0) { return this.tokens[this.i + k]; }
  done() { return this.i >= this.tokens.length; }
  next() { return this.tokens[this.i++]; }
  isWord(w, k = 0) {
    const t = this.peek(k);
    return !!t && t.type === 'ident' && !t.quoted && t.lower === w;
  }
  isPunct(p, k = 0) {
    const t = this.peek(k);
    return !!t && t.type === 'punct' && t.value === p;
  }
  eatWord(w) { if (this.isWord(w)) { this.i++; return true; } return false; }
  eatPunct(p) { if (this.isPunct(p)) { this.i++; return true; } return false; }
  expectWord(w) { if (!this.eatWord(w)) throw new ParseFail(`期望关键字 ${w}`); }
  expectPunct(p) { if (!this.eatPunct(p)) throw new ParseFail(`期望符号 ${p}`); }

  /** 限定名：schema.table → table（public 前缀归一），其余保留 schema.name。 */
  name() {
    const t = this.cur;
    if (!t || t.type !== 'ident') throw new ParseFail('期望标识符');
    this.i++;
    const parts = [t.quoted ? t.value : t.lower];
    while (this.isPunct('.')) {
      this.i++;
      const n = this.next();
      if (!n || n.type !== 'ident') throw new ParseFail('限定名不完整');
      parts.push(n.quoted ? n.value : n.lower);
    }
    if (parts.length === 1) return parts[0];
    if (parts.length === 2 && parts[0] === 'public') return parts[1];
    return parts.join('.');
  }
}

function eatIfNotExists(c) {
  if (c.isWord('if') && c.isWord('not', 1) && c.isWord('exists', 2)) { c.i += 3; return true; }
  return false;
}

function eatIfExists(c) {
  if (c.isWord('if') && c.isWord('exists', 1)) { c.i += 2; return true; }
  return false;
}

/**
 * @param {import('./sql.mjs').Token[]} tokens
 * @returns {{ops:object[], notes:{opaque?:string, data?:string}}}
 */
export function parseStatement(tokens) {
  const c = new Cursor(tokens);
  const ops = [];
  const notes = {};
  try {
    const first = c.cur;
    if (!first || first.type !== 'ident') throw new ParseFail('语句不以关键字开头');
    if (first.quoted) throw new ParseFail('语句以带引号的标识符开头');
    const kw = first.lower;

    if (kw === 'create') { c.next(); parseCreate(c, ops); return { ops, notes }; }
    if (kw === 'alter') { c.next(); parseAlter(c, ops); return { ops, notes }; }
    if (kw === 'drop') { c.next(); parseDrop(c, ops); return { ops, notes }; }
    if (kw === 'do') throw new ParseFail('DO 块可以执行任意逻辑');
    if (DATA_KEYWORDS.has(kw)) {
      notes.data = kw.toUpperCase();
      // TRUNCATE 会销毁数据；其余 DML 同样不可回滚，但语义在规则层区分
      if (kw === 'truncate') notes.dataDestructive = true;
      return { ops, notes };
    }
    if (NOISE_KEYWORDS.has(kw)) return { ops, notes };

    throw new ParseFail(`不建模的语句类型 ${kw.toUpperCase()}`);
  } catch (err) {
    if (err instanceof ParseFail) return { ops: [], notes: { opaque: err.message } };
    throw err;
  }
}

// ── CREATE ───────────────────────────────────────────────────────────────────

function parseCreate(c, ops) {
  let unique = false;
  if (c.eatWord('or')) throw new ParseFail('CREATE OR REPLACE 属于不建模的对象');
  if (c.eatWord('unique')) unique = true;
  c.eatWord('unlogged');
  c.eatWord('temp');
  c.eatWord('temporary');
  c.eatWord('global');
  c.eatWord('local');

  if (c.eatWord('table')) return parseCreateTable(c, ops);
  if (c.eatWord('index')) return parseCreateIndex(c, ops, unique);
  if (c.eatWord('type')) return parseCreateType(c, ops);
  throw new ParseFail('不建模的 CREATE 对象');
}

function parseCreateTable(c, ops) {
  const ifNotExists = eatIfNotExists(c);
  const name = c.name();
  if (!c.isPunct('(')) throw new ParseFail('CREATE TABLE 缺少列定义');
  c.next();

  const columns = {};
  const constraints = {};

  while (!c.done() && !c.isPunct(')')) {
    if (isTableConstraintStart(c)) {
      const inner = collectUntilTopComma(c);
      const cons = parseTableConstraint(inner, name);
      if (cons) constraints[cons.name] = cons;
    } else {
      const colName = c.name();
      const type = parseType(c);
      const col = { name: colName, type, notNull: false, default: null };
      parseColumnModifiers(c, col);
      columns[colName] = col;
    }
    if (!c.eatPunct(',')) break;
  }
  c.expectPunct(')');

  // 行内 PRIMARY KEY / UNIQUE 在 PG 里会生成可预测名字的约束，
  // down 往往按那个名字 DROP，所以必须补出来（否则会误报 RP007）。
  for (const col of Object.values(columns)) {
    if (col.primaryKey) {
      col.notNull = true;
      const cname = truncateIdent(`${name}_pkey`);
      constraints[cname] ??= { name: cname, kind: 'primary key', columns: [col.name], expr: null };
    }
    if (col.unique) {
      const cname = truncateIdent(`${name}_${col.name}_key`);
      constraints[cname] ??= { name: cname, kind: 'unique', columns: [col.name], expr: null };
    }
    delete col.primaryKey;
    delete col.unique;
  }

  ops.push({ kind: 'create_table', name, ifNotExists, columns, constraints });
}

function parseCreateIndex(c, ops, unique) {
  const concurrently = c.eatWord('concurrently');
  const ifNotExists = eatIfNotExists(c);
  const name = c.name();
  c.expectWord('on');
  c.eatWord('only');
  const table = c.name();
  let method = 'btree';
  if (c.eatWord('using')) {
    const m = c.cur;
    if (!m || m.type !== 'ident') throw new ParseFail('USING 后缺少索引方法');
    method = m.lower;
    c.next();
  }
  if (!c.isPunct('(')) throw new ParseFail('CREATE INDEX 缺少列清单');
  const inner = collectParenGroup(c);
  const columns = splitTopCommas(inner).map((group) => joinTokens(group));
  if (!columns.length) throw new ParseFail('CREATE INDEX 列清单为空');
  if (c.eatWord('where')) readExprUntil(c, new Set());
  ops.push({ kind: 'create_index', name, table, columns, unique, method, ifNotExists, concurrently });
}

function parseCreateType(c, ops) {
  const name = c.name();
  c.expectWord('as');
  c.expectWord('enum');
  if (!c.isPunct('(')) throw new ParseFail('ENUM 缺少值列表');
  const inner = collectParenGroup(c);
  const values = inner.filter((t) => t.type === 'string').map((t) => t.value);
  if (!values.length) throw new ParseFail('ENUM 值列表为空');
  ops.push({ kind: 'create_enum', name, values });
}

// ── ALTER ────────────────────────────────────────────────────────────────────

function parseAlter(c, ops) {
  if (c.eatWord('type')) return parseAlterType(c, ops);
  if (!c.eatWord('table')) throw new ParseFail('不建模的 ALTER 对象');

  const ifExists = eatIfExists(c);
  c.eatWord('only');
  const table = c.name();
  c.eatPunct('*');

  let guard = 0;
  while (!c.done()) {
    if (guard++ > 50) throw new ParseFail('ALTER TABLE 动作过多');
    parseAlterAction(c, table, ops, ifExists);
    if (!c.eatPunct(',')) break;
  }
}

function parseAlterAction(c, table, ops, tableIfExists) {
  if (c.eatWord('add')) {
    if (c.eatWord('constraint')) {
      const cons = parseAlterConstraint(c, table);
      ops.push({ kind: 'add_constraint', table, constraint: cons, ifExists: tableIfExists });
      return;
    }
    c.eatWord('column');
    const ifNotExists = eatIfNotExists(c);
    const colName = c.name();
    const type = parseType(c);
    const col = { name: colName, type, notNull: false, default: null };
    parseColumnModifiers(c, col);
    ops.push({ kind: 'add_column', table, column: col, ifNotExists, ifExists: tableIfExists });
    return;
  }

  if (c.eatWord('drop')) {
    if (c.eatWord('constraint')) {
      const ifExists = eatIfExists(c);
      const name = c.name();
      c.eatWord('cascade') || c.eatWord('restrict');
      ops.push({ kind: 'drop_constraint', table, name, ifExists: ifExists || tableIfExists });
      return;
    }
    c.eatWord('column');
    const ifExists = eatIfExists(c);
    const column = c.name();
    c.eatWord('cascade') || c.eatWord('restrict');
    ops.push({ kind: 'drop_column', table, column, ifExists: ifExists || tableIfExists });
    return;
  }

  if (c.eatWord('rename')) {
    if (c.eatWord('to')) {
      const to = c.name();
      ops.push({ kind: 'rename_table', from: table, to });
      return;
    }
    if (c.eatWord('column')) {
      const from = c.name();
      c.expectWord('to');
      const to = c.name();
      ops.push({ kind: 'rename_column', table, from, to });
      return;
    }
    if (c.eatWord('constraint')) {
      const from = c.name();
      c.expectWord('to');
      const to = c.name();
      ops.push({ kind: 'rename_constraint', table, from, to });
      return;
    }
    throw new ParseFail('不支持的 RENAME 形式');
  }

  if (c.eatWord('alter')) {
    if (c.eatWord('constraint')) {
      // DEFERRABLE / INITIALLY ... 不建模，视为噪音
      c.name();
      return;
    }
    c.eatWord('column');
    const column = c.name();

    // 注意：这里不能用 `c.eatWord('set') && c.eatWord('data')` 的短路写法——
    // 第一个条件为真、第二个为假时会**留下被消费掉的 set**，光标错位后整条语句被误判为不支持。
    let typeMode = false;
    if (c.eatWord('type')) typeMode = true;
    else if (c.isWord('set') && c.isWord('data', 1) && c.isWord('type', 2)) { c.i += 3; typeMode = true; }
    if (typeMode) {
      const type = parseType(c);
      if (c.eatWord('using')) readExprUntil(c, new Set());
      ops.push({ kind: 'alter_type', table, column, type });
      return;
    }
    if (c.eatWord('set')) {
      if (c.eatWord('not')) { c.expectWord('null'); ops.push({ kind: 'set_not_null', table, column }); return; }
      if (c.eatWord('default')) {
        const value = readExprUntil(c, new Set());
        ops.push({ kind: 'set_default', table, column, value });
        return;
      }
      if (c.eatWord('statistics') || c.eatWord('storage') || c.eatWord('compression')) return;
      throw new ParseFail('不支持的 ALTER COLUMN SET');
    }
    if (c.eatWord('drop')) {
      if (c.eatWord('not')) { c.expectWord('null'); ops.push({ kind: 'drop_not_null', table, column }); return; }
      if (c.eatWord('default')) { ops.push({ kind: 'drop_default', table, column }); return; }
      if (c.eatWord('identity')) return;
      throw new ParseFail('不支持的 ALTER COLUMN DROP');
    }
    if (c.eatWord('add') && c.eatWord('generated')) return;
    throw new ParseFail('不支持的 ALTER COLUMN 动作');
  }

  // 结构无关或不在模型内的动作：显式列白名单，避免「没认出来也当没事」
  for (const noise of ['set', 'reset', 'owner', 'cluster', 'enable', 'disable', 'force', 'no', 'validate', 'replica', 'attach', 'detach', 'inherit']) {
    if (c.isWord(noise)) {
      if (noise === 'attach' || noise === 'detach' || noise === 'inherit') {
        throw new ParseFail(`ALTER TABLE ${noise.toUpperCase()} 改变分区/继承结构，不在模型内`);
      }
      return;
    }
  }
  throw new ParseFail('不支持的 ALTER TABLE 动作');
}

function parseAlterConstraint(c, table) {
  const name = c.name();
  const kind = parseConstraintKind(c);
  const columns = [];
  let expr = null;
  if (kind === 'check' || kind === 'exclude') {
    if (c.isPunct('(')) expr = joinTokens(collectParenGroup(c));
  } else if (c.isPunct('(')) {
    const inner = collectParenGroup(c);
    for (const group of splitTopCommas(inner)) {
      if (group.length === 1 && group[0].type === 'ident') columns.push(group[0].quoted ? group[0].value : group[0].lower);
      else columns.push(joinTokens(group));
    }
  }
  let ref = null;
  if (c.eatWord('references')) ref = c.name();
  if (c.eatWord('not') && c.eatWord('valid')) { /* NOT VALID 不改变模型 */ }
  return { name, kind, columns, expr, ref };
}

function parseAlterType(c, ops) {
  const name = c.name();
  if (!c.eatWord('add')) throw new ParseFail('不建模的 ALTER TYPE');
  c.expectWord('value');
  const ifNotExists = eatIfNotExists(c);
  const v = c.cur;
  if (!v || v.type !== 'string') throw new ParseFail('ADD VALUE 缺少字符串字面量');
  c.next();
  if (c.eatWord('before') || c.eatWord('after')) {
    const t = c.cur;
    if (t && t.type === 'string') c.next();
  }
  ops.push({ kind: 'add_enum_value', name, value: v.value, ifNotExists });
}

// ── DROP ─────────────────────────────────────────────────────────────────────

function parseDrop(c, ops) {
  if (c.eatWord('table')) {
    const ifExists = eatIfExists(c);
    for (const name of parseNameList(c)) ops.push({ kind: 'drop_table', name, ifExists });
    c.eatWord('cascade') || c.eatWord('restrict');
    return;
  }
  if (c.eatWord('index')) {
    c.eatWord('concurrently');
    const ifExists = eatIfExists(c);
    for (const name of parseNameList(c)) ops.push({ kind: 'drop_index', name, ifExists });
    c.eatWord('cascade') || c.eatWord('restrict');
    return;
  }
  throw new ParseFail('不建模的 DROP 对象');
}

function parseNameList(c) {
  const names = [c.name()];
  while (c.eatPunct(',')) names.push(c.name());
  return names;
}

// ── 列定义 / 类型 / 约束 ──────────────────────────────────────────────────────

function parseColumnModifiers(c, col) {
  let guard = 0;
  while (!c.done() && !c.isPunct(',') && !c.isPunct(')')) {
    if (guard++ > 100) throw new ParseFail('列修饰符过多');
    if (c.isWord('not') && c.isWord('null', 1)) { c.i += 2; col.notNull = true; continue; }
    if (c.eatWord('null')) continue;
    if (c.isWord('default')) {
      c.next();
      col.default = readExprUntil(c, TYPE_STOP);
      continue;
    }
    if (c.isWord('primary')) { c.next(); c.eatWord('key'); col.primaryKey = true; continue; }
    if (c.eatWord('unique')) { col.unique = true; continue; }
    if (c.eatWord('references')) {
      c.name();
      if (c.isPunct('(')) collectParenGroup(c);
      continue;
    }
    if (c.eatWord('check')) {
      if (c.isPunct('(')) collectParenGroup(c);
      continue;
    }
    if (c.eatWord('collate')) { c.name(); continue; }
    if (c.eatWord('generated')) {
      // GENERATED ALWAYS AS (...) STORED / GENERATED BY DEFAULT AS IDENTITY
      // 注意不能一路吞到行尾：`... AS IDENTITY PRIMARY KEY` 里的 PRIMARY KEY 还要认
      let depth = 0;
      while (!c.done()) {
        const t = c.cur;
        if (t.type === 'punct' && t.value === '(') depth++;
        if (t.type === 'punct' && t.value === ')') {
          if (depth === 0) break;
          depth--;
        }
        if (t.type === 'punct' && t.value === ',' && depth === 0) break;
        if (depth === 0 && t.type === 'ident' && !t.quoted
          && ['primary', 'unique', 'not', 'references', 'check', 'constraint', 'collate'].includes(t.lower)) break;
        c.next();
      }
      continue;
    }
    if (c.eatWord('constraint')) { c.name(); continue; }
    throw new ParseFail('不支持的列修饰符');
  }
}

function parseType(c) {
  const parts = [];
  let depth = 0;
  while (!c.done()) {
    const t = c.cur;
    if (t.type === 'punct') {
      if (t.value === '(') { depth++; parts.push('('); c.next(); continue; }
      if (t.value === ')') {
        if (depth === 0) break;
        depth--; parts.push(')'); c.next(); continue;
      }
      if (t.value === ',') {
        if (depth === 0) break;
        parts.push(','); c.next(); continue;
      }
      if (t.value === '[' || t.value === ']') { parts.push(t.value); c.next(); continue; }
      break;
    }
    if (t.type === 'ident' && depth === 0 && !t.quoted && TYPE_STOP.has(t.lower)) break;
    parts.push(t.type === 'ident' && !t.quoted ? t.lower : t.raw);
    c.next();
  }
  if (!parts.length) throw new ParseFail('缺少类型');
  return canonicalType(joinParts(parts));
}

function joinParts(parts) {
  return parts.join(' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)/g, ')')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\[\s*\]/g, '[]')
    .replace(/\s+/g, ' ')
    .trim();
}

const TYPE_ALIASES = new Map([
  ['int', 'integer'], ['int4', 'integer'], ['int2', 'smallint'], ['int8', 'bigint'],
  ['bool', 'boolean'],
  ['varchar', 'character varying'], ['char', 'character'],
  ['decimal', 'numeric'],
  ['float4', 'real'], ['float8', 'double precision'],
]);

/**
 * 类型同义词归一化。
 *
 * 不归一化的话，up 写 `varchar(255)`、down 写 `character varying(255)`
 * 会被判成「类型被改写」——这是纯误报，而误报会让工具被关掉。
 */
export function canonicalType(raw) {
  let t = String(raw).replace(/\s+/g, ' ').trim().toLowerCase();
  let suffix = '';
  if (t.endsWith('[]')) { suffix = '[]'; t = t.slice(0, -2).trim(); }
  let base = t;
  let args = '';
  const paren = t.indexOf('(');
  if (paren > 0) { base = t.slice(0, paren).trim(); args = t.slice(paren); }
  if (base === 'timestamp') base = 'timestamp without time zone';
  else if (base === 'time') base = 'time without time zone';
  else if (base === 'timestamptz') base = 'timestamp with time zone';
  else if (base === 'timetz') base = 'time with time zone';
  else if (TYPE_ALIASES.has(base)) base = TYPE_ALIASES.get(base);
  args = args.replace(/\s*,\s*/g, ',').replace(/\s+/g, '');
  return `${base}${args}${suffix}`;
}

function isTableConstraintStart(c) {
  return ['constraint', 'primary', 'unique', 'foreign', 'check', 'exclude'].some((w) => c.isWord(w));
}

function parseTableConstraint(tokens, table) {
  const c = new Cursor(tokens);
  let name = null;
  if (c.eatWord('constraint')) name = c.name();
  const kind = parseConstraintKind(c);
  const columns = [];
  let expr = null;

  if (kind === 'check' || kind === 'exclude') {
    if (c.isPunct('(')) expr = joinTokens(collectParenGroup(c));
  } else if (c.isPunct('(')) {
    const inner = collectParenGroup(c);
    for (const group of splitTopCommas(inner)) {
      if (group.length === 1 && group[0].type === 'ident') columns.push(group[0].quoted ? group[0].value : group[0].lower);
      else columns.push(joinTokens(group));
    }
  }
  let ref = null;
  if (c.eatWord('references')) ref = c.name();

  if (!name) {
    // PG 的默认约束名是可预测的；check 例外（列级/表级规则不同），直接跳过不建模
    if (kind === 'primary key') name = truncateIdent(`${table}_pkey`);
    else if (kind === 'unique') name = truncateIdent(`${table}_${columns.join('_')}_key`);
    else if (kind === 'foreign key') name = truncateIdent(`${table}_${columns.join('_')}_fkey`);
    else return null;
  }
  return { name, kind, columns, expr, ref };
}

function parseConstraintKind(c) {
  if (c.eatWord('primary')) { c.eatWord('key'); return 'primary key'; }
  if (c.eatWord('unique')) return 'unique';
  if (c.eatWord('foreign')) { c.eatWord('key'); return 'foreign key'; }
  if (c.eatWord('check')) return 'check';
  if (c.eatWord('exclude')) return 'exclude';
  throw new ParseFail('未知约束类型');
}

function truncateIdent(name) {
  return name.length <= 63 ? name : name.slice(0, 63);
}

// ── token 工具 ───────────────────────────────────────────────────────────────

function joinTokens(tokens) {
  const raw = tokens
    .map((t) => (t.type === 'ident' ? (t.quoted ? t.raw : t.lower) : t.raw))
    .join(' ');
  return raw
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)/g, ')')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*\[\s*\]/g, '[]')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 消费到顶层逗号或右括号（都不消费）。 */
function collectUntilTopComma(c) {
  const out = [];
  let depth = 0;
  while (!c.done()) {
    const t = c.cur;
    if (t.type === 'punct' && t.value === '(') depth++;
    if (t.type === 'punct' && t.value === ')') {
      if (depth === 0) break;
      depth--;
    }
    if (t.type === 'punct' && t.value === ',' && depth === 0) break;
    out.push(t);
    c.next();
  }
  return out;
}

/** 消费一对括号，返回括号内 token。 */
function collectParenGroup(c) {
  c.expectPunct('(');
  const out = [];
  let depth = 1;
  while (!c.done()) {
    const t = c.cur;
    if (t.type === 'punct' && t.value === '(') depth++;
    if (t.type === 'punct' && t.value === ')') {
      depth--;
      if (depth === 0) { c.next(); return out; }
    }
    out.push(t);
    c.next();
  }
  throw new ParseFail('括号未闭合');
}

function splitTopCommas(tokens) {
  const groups = [];
  let current = [];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === 'punct' && t.value === '(') depth++;
    if (t.type === 'punct' && t.value === ')') depth--;
    if (t.type === 'punct' && t.value === ',' && depth === 0) {
      if (current.length) groups.push(current);
      current = [];
      continue;
    }
    current.push(t);
  }
  if (current.length) groups.push(current);
  return groups;
}

/** 读表达式直到顶层逗号/右括号，或遇到 stop 关键字。 */
function readExprUntil(c, stop) {
  const out = [];
  let depth = 0;
  while (!c.done()) {
    const t = c.cur;
    if (t.type === 'punct' && t.value === '(') depth++;
    if (t.type === 'punct' && t.value === ')') {
      if (depth === 0) break;
      depth--;
    }
    if (t.type === 'punct' && t.value === ',' && depth === 0) break;
    if (t.type === 'ident' && depth === 0 && !t.quoted && stop.has(t.lower)) break;
    out.push(t);
    c.next();
  }
  return out.length ? joinTokens(out) : null;
}
