/**
 * 符号化 schema 模型 + 结构比对。
 *
 * 纯叶子模块（零内部 import）：模型不知道 SQL，也不知道规则，只负责「两份状态差在哪」。
 * 这一层是回滚验证的地基——如果比对把「索引随表一起消失」也报成两条，
 * 报告就会用噪音淹没真正的问题。
 */

/** @returns {{tables:Object, indexes:Object, enums:Object}} */
export function emptyState() {
  return { tables: {}, indexes: {}, enums: {} };
}

export function cloneState(state) {
  return structuredClone(state);
}

export function emptyTable(name) {
  return { name, columns: {}, constraints: {} };
}

const sortedKeys = (obj) => Object.keys(obj).sort();

/**
 * before → after 的结构差异。
 *
 * 比对纪律：
 *  - 表整体缺失/新增时，不再逐列/逐索引重复报（父对象没了，子对象跟着没是必然）；
 *  - 只比「属性是否相等」，不猜「哪个更安全」——那是规则层的事。
 *
 * @param {ReturnType<typeof emptyState>} before
 * @param {ReturnType<typeof emptyState>} after
 */
export function diffStates(before, after) {
  const missing = [];
  const extra = [];
  const altered = [];

  const beforeTables = before.tables ?? {};
  const afterTables = after.tables ?? {};
  const beforeIndexes = before.indexes ?? {};
  const afterIndexes = after.indexes ?? {};
  const beforeEnums = before.enums ?? {};
  const afterEnums = after.enums ?? {};

  for (const name of sortedKeys(beforeTables)) {
    if (!afterTables[name]) missing.push({ kind: 'table', name });
  }
  for (const name of sortedKeys(afterTables)) {
    if (!beforeTables[name]) extra.push({ kind: 'table', name });
  }

  for (const name of sortedKeys(beforeTables)) {
    const b = beforeTables[name];
    const a = afterTables[name];
    if (!a) continue; // 表没了，列差异无意义
    for (const col of sortedKeys(b.columns)) {
      if (!a.columns[col]) { missing.push({ kind: 'column', table: name, name: col }); continue; }
      for (const field of ['type', 'notNull', 'default']) {
        const bv = b.columns[col][field];
        const av = a.columns[col][field];
        if (!sameValue(bv, av)) altered.push({ kind: 'column', table: name, name: col, field, before: bv, after: av });
      }
    }
    for (const col of sortedKeys(a.columns)) {
      if (!b.columns[col]) extra.push({ kind: 'column', table: name, name: col });
    }
    for (const cons of sortedKeys(b.constraints)) {
      if (!a.constraints[cons]) { missing.push({ kind: 'constraint', table: name, name: cons }); continue; }
      for (const field of ['kind', 'columns', 'expr']) {
        const bv = b.constraints[cons][field];
        const av = a.constraints[cons][field];
        if (!sameValue(bv, av)) altered.push({ kind: 'constraint', table: name, name: cons, field, before: bv, after: av });
      }
    }
    for (const cons of sortedKeys(a.constraints)) {
      if (!b.constraints[cons]) extra.push({ kind: 'constraint', table: name, name: cons });
    }
  }

  for (const name of sortedKeys(beforeIndexes)) {
    const b = beforeIndexes[name];
    const a = afterIndexes[name];
    if (!a) {
      // 表整个没了的话，索引消失是级联结果，不重复报
      if (b.table && !afterTables[b.table] && beforeTables[b.table]) continue;
      missing.push({ kind: 'index', name, table: b.table });
      continue;
    }
    for (const field of ['table', 'columns', 'unique', 'method']) {
      if (!sameValue(b[field], a[field])) {
        altered.push({ kind: 'index', name, table: b.table, field, before: b[field], after: a[field] });
      }
    }
  }
  for (const name of sortedKeys(afterIndexes)) {
    if (beforeIndexes[name]) continue;
    const idx = afterIndexes[name];
    // 表是新增的：索引随表而来，父对象那条已经说明问题
    if (idx.table && afterTables[idx.table] && !beforeTables[idx.table]) continue;
    extra.push({ kind: 'index', name, table: idx.table });
  }

  for (const name of sortedKeys(beforeEnums)) {
    if (!afterEnums[name]) missing.push({ kind: 'enum', name });
  }
  for (const name of sortedKeys(afterEnums)) {
    if (!beforeEnums[name]) { extra.push({ kind: 'enum', name }); continue; }
    const bv = beforeEnums[name].values;
    const av = afterEnums[name].values;
    if (!sameValue(bv, av)) altered.push({ kind: 'enum', name, field: 'values', before: bv, after: av });
  }

  return { missing, extra, altered };
}

function sameValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    return a.every((v, i) => v === b[i]);
  }
  return false;
}

export function isEmptyDiff(diff) {
  return diff.missing.length === 0 && diff.extra.length === 0 && diff.altered.length === 0;
}

export function countDiff(diff) {
  return diff.missing.length + diff.extra.length + diff.altered.length;
}

/** 对象标识：用于「这是同一个对象吗」的判断与去重。 */
export function objectKey(entry) {
  if (entry.kind === 'table' || entry.kind === 'enum') return `${entry.kind}:${entry.name}`;
  if (entry.kind === 'index') return `index:${entry.name}`;
  return `${entry.kind}:${entry.table}.${entry.name}`;
}
