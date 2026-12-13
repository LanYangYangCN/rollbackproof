/**
 * 操作 → 状态变更。所有「这条语句在当前状态下跑不通」都变成 RP008，
 * 所有「对象不在模型里」变成 RP007（strict 模式下升级为 RP008）。
 *
 * 关键约定：**不存在的对象绝不被隐式创建**。
 * 否则「给历史表加一列」会在 down 之后留下一个空表，把干净的回滚报成残留。
 */

import { emptyTable } from './model.mjs';

/**
 * @param {object} state
 * @param {object[]} ops
 * @param {{side:'up'|'down', file:string, strict:boolean, origins?:Map<string,{file:string,line:number}>}} ctx
 */
export function applyOps(state, ops, ctx) {
  const events = [];
  const { side, file, strict } = ctx;
  const origins = ctx.origins ?? new Map();

  const emit = (rule, message, op, extra = {}) => {
    events.push({ rule, side, file, line: op?.line ?? null, message, ...extra });
  };

  const missing = (what, op) => {
    if (strict) emit('RP008', `${what} 不存在，这条语句在当前模型下跑不通`, op);
    else emit('RP007', `${what} 不在模型里，已跳过（未提供 --base 时按历史对象处理）`, op);
  };

  const conflict = (message, op) => emit('RP008', message, op);

  for (const op of ops) {
    switch (op.kind) {
      case 'create_table': {
        if (state.tables[op.name]) {
          if (op.ifNotExists) break;
          conflict(`表 ${op.name} 已存在，CREATE TABLE 会直接报错`, op);
          break;
        }
        const table = emptyTable(op.name);
        for (const [name, col] of Object.entries(op.columns)) table.columns[name] = { ...col };
        for (const [name, cons] of Object.entries(op.constraints)) table.constraints[name] = { ...cons };
        state.tables[op.name] = table;
        origins.set(`table:${op.name}`, { file, line: op.line });
        break;
      }

      case 'drop_table': {
        const table = state.tables[op.name];
        if (!table) {
          if (!op.ifExists) missing(`表 ${op.name}`, op);
          break;
        }
        for (const [iname, idx] of Object.entries(state.indexes)) {
          if (idx.table === op.name) delete state.indexes[iname];
        }
        delete state.tables[op.name];
        if (side === 'up') {
          emit('RP006', `up 删除了表 ${op.name}，down 只能重建空表，数据无法恢复`, op, { dataLoss: 'DROP_TABLE' });
        }
        break;
      }

      case 'add_column': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        if (table.columns[op.column.name]) {
          if (op.ifNotExists) break;
          conflict(`列 ${op.table}.${op.column.name} 已存在，ADD COLUMN 会直接报错`, op);
          break;
        }
        table.columns[op.column.name] = { ...op.column };
        origins.set(`column:${op.table}.${op.column.name}`, { file, line: op.line });
        break;
      }

      case 'drop_column': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        if (!table.columns[op.column]) {
          if (!op.ifExists) conflict(`列 ${op.table}.${op.column} 不存在，DROP COLUMN 会直接报错`, op);
          break;
        }
        delete table.columns[op.column];
        // PG 会连带删掉依赖该列的索引与约束
        for (const [iname, idx] of Object.entries(state.indexes)) {
          if (idx.table === op.table && idx.columns.some((col) => bareColumn(col) === op.column)) {
            delete state.indexes[iname];
          }
        }
        for (const [cname, cons] of Object.entries(table.constraints)) {
          if ((cons.columns ?? []).some((col) => bareColumn(col) === op.column)) delete table.constraints[cname];
        }
        if (side === 'up') {
          emit('RP006', `up 删除了列 ${op.table}.${op.column}，down 重建的是空列，数据无法恢复`, op, { dataLoss: 'DROP_COLUMN' });
        }
        break;
      }

      case 'alter_type': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        const col = table.columns[op.column];
        if (!col) { conflict(`列 ${op.table}.${op.column} 不存在，ALTER TYPE 会直接报错`, op); break; }
        if (col.type === op.type) break;
        const before = col.type;
        col.type = op.type;
        if (side === 'up') {
          emit('RP006', `up 把列 ${op.table}.${op.column} 的类型从 ${before} 改成 ${op.type}，回滚可能被截断或需要重写`, op, { dataLoss: 'TYPE_CHANGE' });
        }
        break;
      }

      case 'set_not_null': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        const col = table.columns[op.column];
        if (!col) { conflict(`列 ${op.table}.${op.column} 不存在，SET NOT NULL 会直接报错`, op); break; }
        col.notNull = true;
        break;
      }

      case 'drop_not_null': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        const col = table.columns[op.column];
        if (!col) { conflict(`列 ${op.table}.${op.column} 不存在，DROP NOT NULL 会直接报错`, op); break; }
        col.notNull = false;
        break;
      }

      case 'set_default': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        const col = table.columns[op.column];
        if (!col) { conflict(`列 ${op.table}.${op.column} 不存在，SET DEFAULT 会直接报错`, op); break; }
        col.default = op.value;
        break;
      }

      case 'drop_default': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        const col = table.columns[op.column];
        if (!col) { conflict(`列 ${op.table}.${op.column} 不存在，DROP DEFAULT 会直接报错`, op); break; }
        col.default = null;
        break;
      }

      case 'rename_column': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        if (!table.columns[op.from]) { conflict(`列 ${op.table}.${op.from} 不存在，RENAME 会直接报错`, op); break; }
        if (table.columns[op.to]) { conflict(`列 ${op.table}.${op.to} 已存在，RENAME 会撞名`, op); break; }
        table.columns[op.to] = { ...table.columns[op.from], name: op.to };
        delete table.columns[op.from];
        for (const idx of Object.values(state.indexes)) {
          if (idx.table !== op.table) continue;
          idx.columns = idx.columns.map((col) => (bareColumn(col) === op.from ? renameBare(col, op.to) : col));
        }
        for (const cons of Object.values(table.constraints)) {
          if (!cons.columns) continue;
          cons.columns = cons.columns.map((col) => (bareColumn(col) === op.from ? renameBare(col, op.to) : col));
        }
        break;
      }

      case 'rename_table': {
        const table = state.tables[op.from];
        if (!table) { missing(`表 ${op.from}`, op); break; }
        if (state.tables[op.to]) { conflict(`表 ${op.to} 已存在，RENAME 会撞名`, op); break; }
        table.name = op.to;
        state.tables[op.to] = table;
        delete state.tables[op.from];
        for (const idx of Object.values(state.indexes)) if (idx.table === op.from) idx.table = op.to;
        for (const t of Object.values(state.tables)) {
          for (const cons of Object.values(t.constraints)) if (cons.ref === op.from) cons.ref = op.to;
        }
        break;
      }

      case 'rename_constraint': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        if (!table.constraints[op.from]) { conflict(`约束 ${op.table}.${op.from} 不存在，RENAME 会直接报错`, op); break; }
        if (table.constraints[op.to]) { conflict(`约束 ${op.table}.${op.to} 已存在，RENAME 会撞名`, op); break; }
        table.constraints[op.to] = { ...table.constraints[op.from], name: op.to };
        delete table.constraints[op.from];
        break;
      }

      case 'add_constraint': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        const cons = op.constraint;
        if (table.constraints[cons.name]) { conflict(`约束 ${op.table}.${cons.name} 已存在`, op); break; }
        table.constraints[cons.name] = { ...cons };
        origins.set(`constraint:${op.table}.${cons.name}`, { file, line: op.line });
        break;
      }

      case 'drop_constraint': {
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        if (!table.constraints[op.name]) {
          if (!op.ifExists) conflict(`约束 ${op.table}.${op.name} 不存在，DROP CONSTRAINT 会直接报错`, op);
          break;
        }
        delete table.constraints[op.name];
        break;
      }

      case 'create_index': {
        if (state.indexes[op.name]) {
          if (op.ifNotExists) break;
          conflict(`索引 ${op.name} 已存在，CREATE INDEX 会直接报错`, op);
          break;
        }
        const table = state.tables[op.table];
        if (!table) { missing(`表 ${op.table}`, op); break; }
        let badColumn = false;
        for (const col of op.columns) {
          const bare = bareColumn(col);
          if (bare === null) continue; // 表达式索引（如 lower(email)）无法静态校验
          if (!table.columns[bare]) {
            conflict(`索引 ${op.name} 引用了不存在的列 ${op.table}.${bare}`, op);
            badColumn = true;
            break;
          }
        }
        if (badColumn) break;
        state.indexes[op.name] = {
          name: op.name,
          table: op.table,
          columns: [...op.columns],
          unique: op.unique,
          method: op.method,
        };
        origins.set(`index:${op.name}`, { file, line: op.line });
        break;
      }

      case 'drop_index': {
        if (!state.indexes[op.name]) {
          if (!op.ifExists) conflict(`索引 ${op.name} 不存在，DROP INDEX 会直接报错`, op);
          break;
        }
        delete state.indexes[op.name];
        break;
      }

      case 'create_enum': {
        if (state.enums[op.name]) { conflict(`枚举 ${op.name} 已存在`, op); break; }
        state.enums[op.name] = { name: op.name, values: [...op.values] };
        origins.set(`enum:${op.name}`, { file, line: op.line });
        break;
      }

      case 'add_enum_value': {
        const e = state.enums[op.name];
        if (!e) { missing(`枚举 ${op.name}`, op); break; }
        if (e.values.includes(op.value)) {
          if (op.ifNotExists) break;
          conflict(`枚举 ${op.name} 已有值 ${op.value}`, op);
          break;
        }
        e.values.push(op.value);
        break;
      }

      default:
        conflict(`未实现的操作 ${op.kind}`, op);
    }
  }

  return { events };
}

/** `users.email` / `email` / `lower(email)` → 裸列名；表达式返回 null。 */
export function bareColumn(expr) {
  const s = String(expr).trim();
  if (/^[a-z_][a-z0-9_$]*$/.test(s)) return s;
  const m = /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_$]*)$/.exec(s);
  if (m) return m[2];
  return null;
}

function renameBare(expr, to) {
  const s = String(expr).trim();
  const m = /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_$]*)$/.exec(s);
  if (m) return `${m[1]}.${to}`;
  return to;
}
