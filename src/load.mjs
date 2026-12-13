/**
 * 迁移文件发现与装载。支持三种主流布局：
 *   <dir>/0001_x.up.sql + 0001_x.down.sql        （golang-migrate / goose 双文件）
 *   <dir>/0001_x.sql（-- +goose Up / Down）       （goose 单文件）
 *   <dir>/0001_x.sql（-- migrate:up / :down）     （dbmate）
 */

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { splitSections, splitStatements } from './sql.mjs';
import { UsageError } from './errors.mjs';
import { parseStatement } from './parse.mjs';
import { emptyState } from './model.mjs';
import { applyOps } from './apply.mjs';

const PAIR_RE = /^(\d+)[_-](.+)\.(up|down)\.sql$/i;
const SINGLE_RE = /^(\d+)[_-](.+)\.sql$/i;

/**
 * @param {string} target 目录或单个 .sql 文件
 * @returns {{migrations:Array, format:string}}
 */
export function loadTarget(target) {
  const abs = resolve(target);
  if (!existsSync(abs)) throw new UsageError(`路径不存在：${target}`);
  const st = statSync(abs);
  if (st.isFile()) {
    const one = loadSingleFile(abs);
    if (!one) throw new UsageError(`无法识别迁移文件：${basename(abs)}`, '文件名需要形如 0001_name.up.sql 或带 up/down 分段标记');
    return { migrations: [one], format: one.format };
  }
  return loadDir(abs);
}

function loadDir(dir) {
  const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.sql')).sort();
  if (!files.length) throw new UsageError(`目录里没有 .sql 迁移文件：${dir}`);

  /** @type {Map<string, {id:string, upFile?:string, downFile?:string, single?:string}>} */
  const buckets = new Map();
  for (const f of files) {
    const pair = PAIR_RE.exec(f);
    if (pair) {
      const id = `${pair[1]}_${pair[2]}`;
      const bucket = buckets.get(id) ?? { id };
      if (pair[3].toLowerCase() === 'up') bucket.upFile = join(dir, f);
      else bucket.downFile = join(dir, f);
      buckets.set(id, bucket);
      continue;
    }
    const single = SINGLE_RE.exec(f);
    if (single) {
      const id = `${single[1]}_${single[2]}`;
      buckets.set(id, { id, single: join(dir, f) });
      continue;
    }
    throw new UsageError(`无法识别的文件名：${f}`, '期望 0001_name.up.sql / 0001_name.down.sql / 0001_name.sql');
  }

  const migrations = [];
  for (const bucket of buckets.values()) {
    if (bucket.single) {
      migrations.push(loadSingleFile(bucket.single));
      continue;
    }
    if (!bucket.upFile) {
      throw new UsageError(`只有 down 没有 up：${basename(bucket.downFile)}`, 'down 必须与同名 up 配对');
    }
    migrations.push({
      id: bucket.id,
      format: 'paired',
      up: { file: displayPath(bucket.upFile), sql: readFileSync(bucket.upFile, 'utf8') },
      down: bucket.downFile ? { file: displayPath(bucket.downFile), sql: readFileSync(bucket.downFile, 'utf8') } : null,
    });
  }

  migrations.sort((a, b) => {
    const na = Number(a.id.split('_')[0]);
    const nb = Number(b.id.split('_')[0]);
    if (na !== nb) return na - nb;
    return a.id.localeCompare(b.id);
  });

  const formats = [...new Set(migrations.map((m) => m.format))];
  return { migrations, format: formats.length === 1 ? formats[0] : 'mixed' };
}

function loadSingleFile(file) {
  const sql = readFileSync(file, 'utf8');
  const sections = splitSections(sql);
  const id = migrationIdFromFile(file);
  const shown = displayPath(file);
  if (sections.dialect) {
    return {
      id,
      format: sections.dialect,
      up: { file: shown, sql: sections.up },
      down: sections.down === null ? null : { file: shown, sql: sections.down },
    };
  }
  const pair = PAIR_RE.exec(basename(file));
  if (pair && pair[3].toLowerCase() === 'down') return null;
  if (pair) {
    const downPath = join(dirname(file), `${pair[1]}_${pair[2]}.down.sql`);
    return {
      id,
      format: 'paired',
      up: { file: shown, sql },
      down: existsSync(downPath) ? { file: displayPath(downPath), sql: readFileSync(downPath, 'utf8') } : null,
    };
  }
  return { id, format: 'single', up: { file: shown, sql }, down: null };
}

/**
 * 报告里展示的路径：在工作目录内就用相对路径，避免 JSON 输出泄漏机器绝对路径
 * （也方便把 README 里的示例输出原样贴出来）。工作目录外仍给绝对路径，不做美化。
 */
function displayPath(file) {
  const r = relative(process.cwd(), file);
  return r && !r.startsWith('..') ? r : file;
}

function migrationIdFromFile(file) {
  const base = basename(file, extname(file));
  return base.replace(/\.(up|down)$/i, '');
}

/** 语句 + 解析后的 op（带行号）。 */
export function parseSql(sqlText) {
  return splitStatements(sqlText).map((stmt) => {
    const parsed = parseStatement(stmt.tokens);
    for (const op of parsed.ops) op.line = stmt.line;
    return { ...stmt, ...parsed };
  });
}

/** 基线 schema：只用来提供上下文，本身不作为被验证对象。 */
export function loadBase(file) {
  if (!file) return { state: emptyState(), statements: [] };
  const abs = resolve(file);
  if (!existsSync(abs)) throw new UsageError(`基线文件不存在：${file}`);
  const sql = readFileSync(abs, 'utf8');
  const statements = parseSql(sql);
  const state = emptyState();
  for (const stmt of statements) applyOps(state, stmt.ops, { side: 'up', file: abs, strict: false });
  return { state, statements };
}

export { emptyState };
