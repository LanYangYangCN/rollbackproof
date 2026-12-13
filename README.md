# rollbackproof

**迁移能回滚吗？** 不连数据库，静态验证每条 `down` 是否精确还原它自己的 `up`。

零运行时依赖 · 离线可跑 · Node ≥ 20.11 · MIT

---

## 1. 痛点：`down` 写错了，只有上线那天才知道

写迁移时人人都会写 `up`，`down` 往往是最后五分钟补的。而 `down` 的错误**不会在开发时报错**——它只在真正需要回滚的那天暴露，而那天通常已经是事故现场：

| 真实会发生的写法 | 后果 |
| --- | --- |
| `up` 建了索引 `idx_users_email`，`down` 写成 `DROP INDEX IF EXISTS idx_users_email_old` | `IF EXISTS` 把错误吞掉，索引留在库里 |
| `up` 把列 `name` 改名成 `full_name`，`down` 直接 `DROP COLUMN full_name` | 回滚后少一列，应用直接 500 |
| `up` 改默认值为 `'n/a'`，`down` 改回 `'unknown'`（凭记忆写的） | 结构"回来了"，但定义不是原来那个 |
| 两个 PR 并发改同一张表：A 把 `email` 改名，B 在 `email` 上建索引 | 按合并顺序执行时 `up` 自己就跑不通 |

这四类错误的共同点：**语法全对，语义全错**。数据库不会拦，代码评审很难看出来，`IF EXISTS` 还会主动帮忙掩盖。

## 2. 现有工具都在查别的问题

| 工具 | 检查什么 | 为什么不解决这件事 |
| --- | --- | --- |
| squawk | 单条 SQL 的危险模式（加非空列、建索引锁表…） | 67 条规则全部针对**单条语句**，不比较 `up` 与 `down` 的对称性 |
| strong_migrations | Rails 运行时拦截危险迁移 | 需要 Rails + 活数据库；且只管"往前跑安不安全" |
| Atlas `migrate lint` | 迁移的破坏性变更 | 需要 `--dev-url` 起一个真实数据库 |
| roslov/migration-checker | 真跑 up 再跑 down | 需要真实 PDO 连接；无法在纯 CI 静态阶段用 |
| **rollbackproof** | **`down` 跑完，schema 是否精确等于 `up` 之前** | 纯静态、零依赖、不需要数据库、不需要 Docker |

一句话差别：别人查"这条 SQL 危不危险"，本工具查"这条 `down` 到底能不能把库还原"。

## 3. 它怎么判断

把 schema 抽象成一个纯 JS 对象（`{tables, indexes, enums}`），每条语句都是这个对象上的一个状态变换：

```
基线 state ──up──▶ state' ──down──▶ state''
                                     │
                        state'' 与基线 state 逐对象比对
```

比对结果分三类，正好对应三条规则：多出来的对象 → `RP002` 残留；少掉的对象 → `RP003` 缺失；还在但属性变了 → `RP004` 被改写。

**关键设计：顺序验证，不是整栈验证。** 每条 `down` 都对**它自己的起点状态**求逆，而不是所有 `down` 逆序跑完再跟基线比。原因有两条：

1. 整栈模式会掩盖定位——`0005` 的 `down` 写错了，整栈结论只会说"回滚后不一致"，说不出是哪一条；顺序模式直接指向 `0005`。
2. 若每条 `down` 都精确互逆，逆序执行就是一组互逆函数的复合，**数学上必然回到基线**。再跑一遍整栈只是把同一个结论重算一次，而那种"永远通过"的检查正是本项目要消灭的虚假绿灯。

因此本工具**没有** `rollback` 子命令，也不打算加。

## 4. 安装

```console
$ node bin/rollbackproof.mjs --version
0.1.0
```

无需 `npm install`——仓库里没有任何依赖。想全局使用：

```bash
npm link          # 之后可直接 rollbackproof check migrations
```

## 5. 命令

| 命令 | 作用 |
| --- | --- |
| `check` | 按顺序验证每条 `down` 是否精确回到它自己的起点（默认子命令） |
| `rules` | 打印规则表（ID / 名称 / 严重度 / 标题） |
| `explain` | 打印单条规则的触发条件与修法 |
| `help` | 打印帮助 |

## 6. 选项

| 选项 | 作用 |
| --- | --- |
| `--base <schema.sql>` | 基线 schema，`pg_dump --schema-only` 的产物即可。**强烈建议提供**：没有基线时，历史对象一律按"模型外"跳过（`RP007`），检查会退化成"只验本目录内的对象" |
| `--format <text\|json>` | 输出格式，默认 `text` |
| `--ignore <RP001,...>` | 忽略指定规则，可重复或用逗号分隔；报告会写明忽略了几条 |
| `--allow-unverified` | 接受未验证部分不阻断 CI（退出码不再为 3，但结论仍是「不可验证」，不会伪装成通过） |
| `--fail-on-data-loss` | 把「数据不可恢复」从提示升级为硬失败 |
| `--quiet` | 只返回退出码，不打印报告 |
| `-h, --help` | 帮助 |
| `-v, --version` | 版本 |

`--base` 还有一个隐含作用：提供了基线就等于声明"我知道起点是什么"，此时引用模型外的对象会被判为 `RP008` 硬错误而不是 `RP007` 跳过——**声称知道却对不上，比不知道更严重**。

## 7. 规则

| 规则 | 名称 | 严重度 | 含义 |
| --- | --- | --- | --- |
| RP001 | MISSING_DOWN | error | 缺少 down 迁移 |
| RP002 | RESIDUAL_OBJECT | error | 回滚后对象残留 |
| RP003 | MISSING_OBJECT | error | 回滚后对象缺失 |
| RP004 | ALTERED_OBJECT | error | 回滚后定义被改写 |
| RP005 | OPAQUE_STATEMENT | info | 语句无法建模 |
| RP006 | DATA_LOSS | warn | 回滚能还原结构，但还原不了数据 |
| RP007 | UNKNOWN_OBJECT | info | 引用了模型外的对象 |
| RP008 | APPLY_CONFLICT | error | 在已知模型下这条迁移跑不通 |

```console
$ node bin/rollbackproof.mjs explain RP002
RP002 · RESIDUAL_OBJECT · error
标题：回滚后对象残留
触发：down 执行完之后，仍存在 up 之前没有的表 / 列 / 索引 / 约束 / 枚举
修法：在 down 里补上对应的 DROP；注意「删表会连带删索引」这类级联关系
```

`RP006` 值得单独说明：**结构可逆 ≠ 数据可逆**。`up` 里 `DROP COLUMN` 之后，`down` 能把列加回来，但列里的数据永远回不来。这不是错误，是一笔账，所以默认只警告（退出码 0），需要门禁时用 `--fail-on-data-loss`。

## 8. 结论与退出码

每条迁移给一个结论：

| 结论 | 含义 |
| --- | --- |
| 可回滚 | `down` 精确回到起点，且无数据代价 |
| 可回滚（数据不可恢复） | 结构对得上，但 `up` 销毁过数据（`RP006`） |
| 不可回滚 | 结构对不上（`RP002` / `RP003` / `RP004`），或有迁移没有 `down`（`RP001`） |
| 跑不通 | 按当前顺序执行时 `up` 或 `down` 自己就会报错（`RP008`） |
| 不可验证 | 出现模型外语句或对象，结构比对整体弃权（`RP005` / `RP007`） |

进程退出码：

| 退出码 | 含义 |
| --- | --- |
| 0 | 通过 |
| 1 | 发现回滚问题 |
| 2 | 用法或输入错误 |
| 3 | 证据不足（有未验证部分，且未加 `--allow-unverified`） |

退出码 3 是这个工具的核心承诺：**证据不足时弃权，不落进"无问题"分支**。CI 里看到 3，正确反应是补 `--base` 或把未建模对象移出迁移，而不是加 `--allow-unverified` 让它闭嘴。

## 9. 迁移文件布局

| 布局 | 文件名 | 说明 |
| --- | --- | --- |
| `pair` | `0001_x.up.sql` + `0001_x.down.sql` | 最常见的双文件布局；缺 `down` 文件即 `RP001` |
| `goose` | `0001_x.sql`，内含 `-- +goose Up` / `-- +goose Down` | 单文件分段 |
| `golang-migrate` | `0001_x.sql`，内含 `-- +migrate Up` / `-- +migrate Down` | 单文件分段变体 |
| `dbmate` | `0001_x.sql`，内含 `-- migrate:up` / `-- migrate:down` | 单文件分段 |

排序按文件名数字前缀，不是字典序（否则 `10` 会排在 `9` 前面）。

## 10. 实测输出

以下每一段都是真实执行结果，由 `test/docs.test.mjs` 逐行对账——文档改了而输出没改，测试会失败。

**全部可回滚**（`examples/fixtures/reversible`）：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/reversible/migrations --base examples/fixtures/reversible/schema.sql
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/reversible/migrations   基线：examples/fixtures/reversible/schema.sql   迁移：2 个

✓ 0001_add_profile           可回滚
✓ 0002_add_email_index       可回滚

结论：可回滚 2 · 有数据代价 0 · 不可回滚 0 · 跑不通 0 · 不可验证 0
退出码：0
```

**`down` 写错索引名，被 `IF EXISTS` 吞掉**（`residual`）——注意报告会指出残留对象是哪条语句、第几行创建的：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/residual/migrations --base examples/fixtures/residual/schema.sql
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/residual/migrations   基线：examples/fixtures/residual/schema.sql   迁移：1 个

✗ 0001_add_email_index       不可回滚
    RP002  down 之后索引 idx_users_email 仍然存在（由 0001_add_email_index.up.sql 第 1 行创建）

结论：可回滚 0 · 有数据代价 0 · 不可回滚 1 · 跑不通 0 · 不可验证 0
退出码：1（发现 1 个错误）
```

**结构可逆但数据回不来**（`data-loss`）：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/data-loss/migrations --base examples/fixtures/data-loss/schema.sql
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/data-loss/migrations   基线：examples/fixtures/data-loss/schema.sql   迁移：1 个

~ 0001_drop_legacy           可回滚（数据不可恢复）
    RP006  up 删除了列 users.legacy_flag，down 重建的是空列，数据无法恢复  [0001_drop_legacy.up.sql:1]

结论：可回滚 0 · 有数据代价 1 · 不可回滚 0 · 跑不通 0 · 不可验证 0
退出码：0
```

同一份输入加 `--fail-on-data-loss`，只有退出码变：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/data-loss/migrations --base examples/fixtures/data-loss/schema.sql --fail-on-data-loss
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/data-loss/migrations   基线：examples/fixtures/data-loss/schema.sql   迁移：1 个

~ 0001_drop_legacy           可回滚（数据不可恢复）
    RP006  up 删除了列 users.legacy_flag，down 重建的是空列，数据无法恢复  [0001_drop_legacy.up.sql:1]

结论：可回滚 0 · 有数据代价 1 · 不可回滚 0 · 跑不通 0 · 不可验证 0
退出码：1（--fail-on-data-loss 生效）
```

**`down` 多删一步 + 默认值凭记忆写**（`rewrite`），一条迁移报一个问题：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/rewrite/migrations --base examples/fixtures/rewrite/schema.sql
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/rewrite/migrations   基线：examples/fixtures/rewrite/schema.sql   迁移：2 个

✗ 0001_rename_name           不可回滚
    RP003  down 之后缺少列 users.name
✗ 0002_set_default           不可回滚
    RP004  列 users.email 的默认值从 无 变成 'unknown'

结论：可回滚 0 · 有数据代价 0 · 不可回滚 2 · 跑不通 0 · 不可验证 0
退出码：1（发现 2 个错误）
```

**并发改同一张表导致顺序跑不通**（`conflict`）——`0001` 把 `email` 改名成 `email_address`，`0002` 还在 `email` 上建索引。这是顺序验证才抓得到的问题：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/conflict/migrations --base examples/fixtures/conflict/schema.sql
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/conflict/migrations   基线：examples/fixtures/conflict/schema.sql   迁移：2 个

✓ 0001_rename_email          可回滚
✗ 0002_index_email           跑不通
    RP008  索引 idx_users_email 引用了不存在的列 users.email  [0002_index_email.up.sql:1]
    RP008  索引 idx_users_email 不存在，DROP INDEX 会直接报错  [0002_index_email.down.sql:1]

结论：可回滚 1 · 有数据代价 0 · 不可回滚 0 · 跑不通 1 · 不可验证 0
退出码：1（发现 2 个错误）
```

**只有 up，没有 down**（`missing-down`）：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/missing-down/migrations
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/missing-down/migrations   基线：空   迁移：1 个

✗ 0001_create_events         不可回滚
    RP001  没有 down 迁移

结论：可回滚 0 · 有数据代价 0 · 不可回滚 1 · 跑不通 0 · 不可验证 0
退出码：1（发现 1 个错误）
```

**出现建不了模的对象，整体弃权**（`opaque`）：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/opaque/migrations
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/opaque/migrations   基线：空   迁移：1 个

? 0001_add_touch_function    不可验证（已跳过结构比对）
    RP005  无法建模：不建模的 CREATE 对象（CREATE FUNCTION touch_updated_at() RETURNS trigger AS $$ BEGIN …）  [0001_add_touch_function.up.sql:1]
    RP005  无法建模：不建模的 DROP 对象（DROP FUNCTION touch_updated_at()）  [0001_add_touch_function.down.sql:1]

结论：可回滚 0 · 有数据代价 0 · 不可回滚 0 · 跑不通 0 · 不可验证 1
退出码：3（证据不足：存在未验证的语句或对象）
```

加 `--allow-unverified` 只改退出码，不改结论：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/opaque/migrations --allow-unverified
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/opaque/migrations   基线：空   迁移：1 个

? 0001_add_touch_function    不可验证（已跳过结构比对）
    RP005  无法建模：不建模的 CREATE 对象（CREATE FUNCTION touch_updated_at() RETURNS trigger AS $$ BEGIN …）  [0001_add_touch_function.up.sql:1]
    RP005  无法建模：不建模的 DROP 对象（DROP FUNCTION touch_updated_at()）  [0001_add_touch_function.down.sql:1]

结论：可回滚 0 · 有数据代价 0 · 不可回滚 0 · 跑不通 0 · 不可验证 1
退出码：0
```

**没有基线，历史对象按"模型外"处理**（`no-base`）——同一个夹具配上 `--base` 就会变成 `RP008` 硬错误：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/no-base/migrations
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/no-base/migrations   基线：空   迁移：1 个

? 0001_add_note              不可验证（已跳过结构比对）
    RP007  表 orders 不在模型里，已跳过（未提供 --base 时按历史对象处理）  [0001_add_note.up.sql:1]
    RP007  表 orders 不在模型里，已跳过（未提供 --base 时按历史对象处理）  [0001_add_note.down.sql:1]

结论：可回滚 0 · 有数据代价 0 · 不可回滚 0 · 跑不通 0 · 不可验证 1
退出码：3（证据不足：存在未验证的语句或对象）
```

**`--ignore` 忽略规则，但报告不会装作没看见**（`residual` + `--ignore RP002`）：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/residual/migrations --base examples/fixtures/residual/schema.sql --ignore RP002
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/residual/migrations   基线：examples/fixtures/residual/schema.sql   迁移：1 个

✓ 0001_add_email_index       可回滚
    RP002  down 之后索引 idx_users_email 仍然存在（由 0001_add_email_index.up.sql 第 1 行创建）

结论：可回滚 1 · 有数据代价 0 · 不可回滚 0 · 跑不通 0 · 不可验证 0   （--ignore 已忽略 1 条）
退出码：0
```

**单文件分段（goose 风格）也能验**（`single-file`）：

```console
$ node bin/rollbackproof.mjs check examples/fixtures/single-file/0001_single.sql --base examples/fixtures/single-file/schema.sql
rollbackproof 0.1.0 · 回滚可逆性检查
目标：examples/fixtures/single-file/0001_single.sql   基线：examples/fixtures/single-file/schema.sql   迁移：1 个

✓ 0001_single                可回滚

结论：可回滚 1 · 有数据代价 0 · 不可回滚 0 · 跑不通 0 · 不可验证 0
退出码：0
```

### JSON 输出

`--format json` 给 CI 消费，顶层字段如下（`test/docs.test.mjs` 会断言这张表与真实 payload 的键集合一致）：

| 字段 | 含义 |
| --- | --- |
| `name` | 固定 `rollbackproof` |
| `version` | 版本号 |
| `target` | 被检查的目录或文件 |
| `base` | 基线文件，未提供时为 `null` |
| `migrations` | 每条迁移的结论、发现、`upFile` / `downFile`、`skippedDiff`、`ignored` 条数 |
| `findings` | 全部发现（跨迁移汇总，字段同上） |
| `verdict` | 整体结论 |
| `summary` | 五种结论各自的条数 |
| `ignored` | 被 `--ignore` 抑制的发现总数 |
| `exitCode` | 与进程退出码一致的整数 |

## 11. 支持子集与边界

**建模的 DDL**：`CREATE TABLE`（列、主键、唯一、默认值、可空、`GENERATED … AS IDENTITY`）、`CREATE INDEX`（含 `CONCURRENTLY`、`USING`）、`CREATE TYPE … AS ENUM`、`ALTER TABLE`（`ADD/DROP COLUMN`、`ADD/DROP CONSTRAINT`、`RENAME COLUMN/TO/CONSTRAINT`、`ALTER COLUMN TYPE / SET DATA TYPE / SET|DROP NOT NULL / SET|DROP DEFAULT`）、`ALTER TYPE … ADD VALUE`、`DROP TABLE`、`DROP INDEX`。

**不建模**（触发 `RP005`，结构比对整体弃权）：函数、触发器、视图、物化视图、策略、`DO` 块、序列、扩展、`ATTACH PARTITION` / `INHERIT` 等分区与继承动作。

**三条边界，写清楚比藏起来好**：

1. **只比结构，不比数据**。`down` 之后表里有没有数据，本工具不知道也不猜——`RP006` 只记"`up` 销毁过数据"这个事实。
2. **不比 `up` 与 `down` 的文字对称性**。`down` 用完全不同的写法（先删表再重建）也算通过，只要最终状态一致。
3. **不判断"谁对谁错"**。`up` 和 `down` 冲突时（`RP008`），工具只说"按当前顺序跑不通"，不说该改哪一条——这取决于业务意图，工具没有这个信息。

## 12. 测试与对账

当前用例 **108** · 当前公开导出 **36**

```bash
npm test            # node --test，98 个用例
npm run demo        # 端到端演示，断言的是结论正确而非"能跑通"
npm run check:readme # README 里每条命令真跑一遍，零崩溃
npm run sync        # 文档 ↔ 实现 8 项对账
npm run mutate      # 对账的变异测试：故意改坏文档，验证对账能抓到
npm run stress      # 4 并发 × 3 轮，查偶发失败
```

测试构成：词法/语句切分 16 · 语句解析 21 · 状态变换 17 · 结构比对 8 · 编排 12 · CLI 19 · 规则覆盖 4 · **属性测试 3**（120 组随机正逆对必须零发现，120 组变异必须被抓到） · 文档对账。

## 13. 架构

见 [ARCHITECTURE.md](ARCHITECTURE.md)。模块分三层：

| 层 | 模块 | 职责 |
| --- | --- | --- |
| 叶子（零内部依赖） | `sql.mjs` · `model.mjs` · `rules.mjs` | 词法与分段 · 符号化状态与结构比对 · 规则注册表 |
| 语义 | `parse.mjs` · `apply.mjs` | 语句 → 操作 · 操作 → 状态变更（含级联语义） |
| 编排与输出 | `load.mjs` · `analyze.mjs` · `report.mjs` · `cli.mjs` | 文件装载 · 顺序验证 · 三种输出格式 · 参数解析 |

## 14. 许可

MIT
