import { readFileSync } from 'node:fs';
import { UsageError } from './errors.mjs';
import { loadBase, loadTarget } from './load.mjs';
import { analyzeSequence, exitCodeOf } from './analyze.mjs';
import { countVerdicts, formatExplain, formatJson, formatRules, formatText } from './report.mjs';
import { EXIT_CODES, RULES, RULES_BY_ID } from './rules.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `rollbackproof ${pkg.version} — 迁移回滚验证器（不连数据库）

用法：
  rollbackproof check <目录|文件> [选项]     按顺序验证每条 down 是否精确回到它自己的起点
  rollbackproof rules                        打印规则表
  rollbackproof explain <RPxxx>              打印单条规则的触发条件与修法

选项：
  --base <schema.sql>      基线 schema（推荐；pg_dump --schema-only 的产物即可）
  --format <text|json>     输出格式，默认 text
  --ignore <RP001,...>     忽略指定规则（可重复；报告会记下忽略条数）
  --allow-unverified       接受未验证部分不阻断 CI（退出码不再为 3，结论仍是「不可验证」）
  --fail-on-data-loss      把「数据不可恢复」升级为硬失败
  --quiet                  只返回退出码，不打印报告
  -h, --help               帮助
  -v, --version            版本

退出码：0 通过 · 1 发现回滚问题 · 2 用法/输入错误 · 3 证据不足
`;

/**
 * @param {string[]} argv
 */
export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    return fail(err);
  }

  const { command, flags, positional } = parsed;

  try {
    if (flags.version) {
      process.stdout.write(`${pkg.version}\n`);
      return;
    }
    if (flags.help || command === 'help') {
      process.stdout.write(HELP);
      return;
    }
    if (!command) throw new UsageError('缺少子命令', '可用：check / rules / explain');

    if (command === 'rules') {
      process.stdout.write(formatRules(RULES));
      return;
    }
    if (command === 'explain') {
      const id = (positional[0] ?? '').toUpperCase();
      if (!id) throw new UsageError('explain 需要规则 ID', '例：rollbackproof explain RP002');
      const rule = RULES_BY_ID.get(id);
      if (!rule) throw new UsageError(`未知规则：${id}`, `可用：${RULES.map((r) => r.id).join(' / ')}`);
      process.stdout.write(formatExplain(rule));
      return;
    }
    if (command !== 'check') {
      throw new UsageError(`未知子命令：${command}`, '可用：check / rules / explain');
    }
    if (!positional.length) throw new UsageError('缺少要检查的目录或文件', '例：rollbackproof check migrations');
    if (positional.length > 1) throw new UsageError(`多余的参数：${positional.slice(1).join(' ')}`);

    const target = positional[0];
    const format = flags.format ?? 'text';
    if (format !== 'text' && format !== 'json') throw new UsageError(`--format 只能是 text 或 json，收到 ${format}`);

    const ignore = new Set(flags.ignore);
    for (const id of ignore) {
      if (!RULES_BY_ID.has(id)) throw new UsageError(`--ignore 里有未知规则：${id}`);
    }

    const { migrations } = loadTarget(target);
    const base = loadBase(flags.base);
    // 提供基线 = 我们声称知道起点；此时「模型里没有」是硬错误而不是历史对象
    const strict = Boolean(flags.base);

    const analysis = analyzeSequence({ migrations, baseState: base.state, strict, ignore });
    const exitCode = exitCodeOf(analysis.findings, {
      ignore,
      allowUnverified: flags['allow-unverified'],
      failOnDataLoss: flags['fail-on-data-loss'],
    });

    const payload = {
      name: 'rollbackproof',
      version: pkg.version,
      target,
      base: flags.base ?? null,
      migrations: analysis.migrations,
      findings: analysis.findings,
      verdict: analysis.verdict,
      summary: countVerdicts(analysis),
      ignored: analysis.ignored,
      exitCode,
    };

    if (!flags.quiet) {
      process.stdout.write(format === 'json' ? formatJson(payload) : formatText(payload));
    }
    process.exitCode = exitCode;
  } catch (err) {
    fail(err);
  }
}

function fail(err) {
  if (err instanceof UsageError) {
    process.stderr.write(`rollbackproof: ${err.message}\n`);
    if (err.hint) process.stderr.write(`  ${err.hint}\n`);
    process.exitCode = EXIT_CODES.USAGE;
    return;
  }
  process.stderr.write(`rollbackproof: 内部错误：${err?.message ?? err}\n`);
  if (err?.stack) process.stderr.write(`${err.stack}\n`);
  process.exitCode = EXIT_CODES.USAGE;
}

export function parseArgs(argv) {
  const flags = { ignore: [] };
  const positional = [];
  let command = null;
  const takesValue = new Set(['base', 'format', 'ignore']);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { flags.help = true; continue; }
    if (a === '--version' || a === '-v') { flags.version = true; continue; }
    if (a === '--fail-on-data-loss') { flags['fail-on-data-loss'] = true; continue; }
    if (a === '--allow-unverified') { flags['allow-unverified'] = true; continue; }
    if (a === '--quiet') { flags.quiet = true; continue; }

    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      const inline = eq > 0 ? a.slice(eq + 1) : null;
      if (!takesValue.has(key)) throw new UsageError(`未知参数：--${key}`);
      const value = inline ?? argv[++i];
      if (value === undefined || value === '') throw new UsageError(`--${key} 需要一个值`);
      if (key === 'ignore') {
        flags.ignore.push(...value.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
      } else {
        flags[key] = value;
      }
      continue;
    }
    if (a.startsWith('-') && a.length > 1) throw new UsageError(`未知参数：${a}`);
    if (!command) command = a;
    else positional.push(a);
  }

  return { command, flags, positional };
}
