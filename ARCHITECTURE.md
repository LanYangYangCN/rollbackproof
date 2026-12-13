# 架构

## 一句话

把 schema 当成一个**符号化状态**，每条迁移的 `up` 是一个状态变换，`down` 是它的候选逆变换；验证就是检查 `down(up(s)) == s`。

## 模块图

```
                      ┌───────────────┐
   .sql 文件 ────────▶│   load.mjs    │  发现 / 配对 / 排序 / 分段
                      └───────┬───────┘
                              │ parseSql()
                      ┌───────▼───────┐      ┌──────────────┐
                      │   sql.mjs     │◀─────│ 语句切分与    │
                      │ (叶子，无内部  │      │ up/down 分段  │
                      │  依赖)        │      └──────────────┘
                      └───────┬───────┘
                              │ Token[]
                      ┌───────▼───────┐
                      │  parse.mjs    │  语句 → 操作(op)，认不出就抛 ParseFail
                      └───────┬───────┘
                              │ Op[]
                      ┌───────▼───────┐      ┌──────────────┐
                      │  apply.mjs    │─────▶│  model.mjs   │  状态变更 + 结构比对
                      │               │      │ (叶子)        │
                      └───────┬───────┘      └──────────────┘
                              │ State
                      ┌───────▼───────┐
                      │ analyze.mjs   │  顺序验证 + 结论 + 退出码
                      └───────┬───────┘
                              │ Finding[]
                      ┌───────▼───────┐
                      │  report.mjs   │  text / json / rules / explain
                      └───────┬───────┘
                              │ string
                      ┌───────▼───────┐
                      │   cli.mjs     │  参数解析 + 退出码
                      └───────────────┘
```

`rules.mjs` 被 `analyze` / `apply` / `report` / `cli` 共同引用，是全项目唯一的规则来源；它本身不依赖任何内部模块。

## 三层与纪律

| 层 | 模块 | 允许依赖 | 为什么这样切 |
| --- | --- | --- | --- |
| 叶子 | `sql.mjs` `model.mjs` `rules.mjs` | 只用 `node:` 内置模块 | 纯函数，可以独立测试，不会因为上层改动而漂移 |
| 语义 | `parse.mjs` `apply.mjs` | 叶子层 | 语句语义集中在这两个文件，新增 DDL 只需改这里 |
| 编排 | `load.mjs` `analyze.mjs` `report.mjs` `cli.mjs` | 全部 | 负责 I/O、顺序、输出与退出码 |

`src/index.mjs` 只做 re-export，不含逻辑——它的作用是让「公开导出数」成为一个可对账的数字。

## 数据流：一条迁移走完的路径

```
load.mjs       0001_x.up.sql  ──splitStatements──▶  Statement[]（带行号）
parse.mjs      每条 Statement  ──parseStatement──▶  Op[]（或 notes.opaque）
analyze.mjs    before = clone(state)
apply.mjs      applyOps(state, upOps)              ──▶  state'（up 之后）
apply.mjs      applyOps(probe, downOps)            ──▶  state''（down 之后，跑在副本上）
model.mjs      diffStates(before, probe)           ──▶  {missing, extra, altered}
analyze.mjs    diff → Finding[] → verdictOf() → exitCodeOf()
report.mjs     Finding[] → 人读文本 / JSON
```

`down` 永远跑在 `probe`（`state'` 的副本）上，所以无论 `down` 写得多离谱，都不会污染后续迁移的起点状态——**一条迁移的错误不会伪装成下一条迁移的错误**。

## 五个核心不变量

1. **不存在的东西绝不被隐式创建。**
   `ALTER TABLE t ADD COLUMN c` 时若 `t` 不在模型里，`apply.mjs` 只发 `RP007`（或 strict 模式下 `RP008`），**不会**凭空建一张空的 `t`。否则「给历史表加列」的 `down` 会在回滚后留下空表，把干净回滚报成 `RP002` 残留。

2. **父对象整体消失/新增时，不逐个子对象重复报。**
   表被删了，就不必再为它的 6 个索引各报一条 `RP003`。`diffStates` 里显式跳过「父对象也变了」的子对象。

3. **未建模语句一律弃权，不猜。**
   出现 `CREATE FUNCTION` 这类语句时，模型已经不完整了，此时任何结构比对结论都是不可靠的。`analyze.mjs` 直接跳过 `diffStates`，结论记 `UNVERIFIABLE`，退出码 3。

4. **顺序验证，不做整栈验证。**
   每条 `down` 对**它自己的起点**求逆。若每条都精确互逆，逆序复合数学上必然回到基线，再跑一遍整栈只是把同一结论重算一次。那种"永远通过"的模式正是本项目要消灭的虚假绿灯——所以**没有** `rollback` 子命令。

5. **规则 ID 与严重度只在一个地方定义。**
   `rules.mjs` 的 `RULES` 是唯一来源；README 表格、`explain` 输出、退出码判定全部从它派生，并由 `test/docs.test.mjs` + `scripts/check-rules-sync.mjs` 双向对账。

## 为什么是「符号化状态」而不是 AST

真实的 SQL 解析需要完整方言语法，那是几百 KB 的解析器。但验证回滚**不需要理解 SQL**，只需要知道"schema 长什么样"。所以本项目把语句**降维**成十几个操作（`create_table` / `add_column` / `rename_column` / `drop_index` …），每个操作只关心模型里那几个字段。

代价是：支持子集之外的语句认不出。这个代价被显式产品化——认不出就报 `RP005` 并弃权，而不是猜一个近似值。

## 级联语义

这是最容易写错、也最容易产生假结论的部分。`apply.mjs` 里显式建模了 PG 的连带行为：

| 动作 | 连带效果 |
| --- | --- |
| `DROP TABLE` | 该表的所有索引一并消失 |
| `DROP COLUMN` | 引用该列的索引、约束一并消失 |
| `RENAME COLUMN` | 索引列清单、约束列清单里的名字同步更新 |
| `RENAME TABLE` | 索引的 `table` 字段、约束的引用同步更新 |
| 行内 `PRIMARY KEY` / `UNIQUE` | 生成可预测名约束：`<table>_pkey` / `<table>_<col>_key`，截断到 63 字符（PG 标识符上限） |

不建模这些，就会把「`up` 删表、`down` 只 `DROP INDEX`」这种错误写法判成通过。

## 类型归一化

`varchar(255)` 与 `character varying(255)` 是同一个类型，`int` 与 `integer`、`timestamptz` 与 `timestamp with time zone`、`decimal` 与 `numeric` 同理。`parse.mjs` 的 `canonicalType()` 在入库前统一，否则会产生大量纯误报——**误报比漏报更致命**，一个满屏假阳性的工具没人会用第二次。

## 测试策略

| 层次 | 文件 | 数量 | 断言什么 |
| --- | --- | --- | --- |
| 词法 | `sql.test.mjs` | 16 | 分号切分、美元引用、嵌套注释、引号标识符大小写、行号 |
| 解析 | `parse.test.mjs` | 21 | 每种 DDL 的操作序列；不支持的语句必须 `opaque` 而非静默忽略 |
| 状态 | `apply.test.mjs` | 17 | 级联、`RP006` 记账方向、`RP007` vs `RP008` 的分界 |
| 比对 | `model.test.mjs` | 8 | 差异分类；父对象变化时不重复报 |
| 编排 | `analyze.test.mjs` | 12 | 8 个夹具的规则 ID 与结论；顺序上下文；`--ignore` |
| 接口 | `cli.test.mjs` | 19 | 三种退出码、五种选项、错误路径 |
| 规则 | `rules-coverage.test.mjs` | 4 | 每条规则都有夹具能触发（无死规则），ID 连续 |
| 属性 | `property.test.mjs` | 3 | 120 组随机正逆对必须零发现；120 组变异必须被抓到 |
| 文档 | `docs.test.mjs` | 10 | README 表格 ↔ 代码常量；README 示例输出 ↔ 实测逐行 |

属性测试是关键补充：手写夹具只能覆盖"想得到的错误"，随机生成 120 组「随机 up + 精确逆操作」能验证**没有假阳性**，随机删掉一条 `down` 能验证**没有假阴性**。两个方向都测，才算验证器。

## 目录

```
bin/rollbackproof.mjs   入口（4 行，只做转发）
src/
  rules.mjs             规则注册表、结论枚举、退出码枚举
  sql.mjs               词法、语句切分、up/down 分段
  model.mjs             符号化状态、结构比对
  parse.mjs             语句 → 操作
  apply.mjs             操作 → 状态变更（含级联）
  load.mjs              文件发现、配对、排序、基线装载
  analyze.mjs           顺序验证、结论、退出码
  report.mjs            text / json / rules / explain
  cli.mjs               参数解析、主流程
  errors.mjs            UsageError（退出码 2）/ ParseFail（内部信号）
  index.mjs             公开导出
examples/
  demo.mjs              端到端演示（断言结论正确）
  fixtures/<case>/      8 个夹具，覆盖全部 8 条规则
scripts/
  check-readme-commands.mjs  README 每条命令真跑一遍
  check-rules-sync.mjs       文档 ↔ 实现 8 项对账
  mutate-sync.mjs            对账的变异测试
  stress.mjs                 4 并发压测
test/                   108 个用例
```
