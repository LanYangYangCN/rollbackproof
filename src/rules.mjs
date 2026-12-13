/**
 * 规则注册表 —— 全项目唯一的规则来源。
 *
 * 纪律：
 *  1. README 规则表由 test/docs.test.mjs 与本表逐行对账；
 *  2. 每条规则必须有能触发的夹具（test/rules-coverage.test.mjs），否则就是死规则；
 *  3. severity 决定退出码，不决定「能不能修」——RP006 是账，不是错。
 */

export const SEVERITIES = ['error', 'warn', 'info'];

export const RULES = [
  {
    id: 'RP001',
    name: 'MISSING_DOWN',
    severity: 'error',
    title: '缺少 down 迁移',
    triggers: 'up 段有语句，但 down 段缺失或只有注释',
    fix: '补写与 up 对称的 down；确实不可回滚的迁移应在文件名或注释里显式标注，而不是留空',
  },
  {
    id: 'RP002',
    name: 'RESIDUAL_OBJECT',
    severity: 'error',
    title: '回滚后对象残留',
    triggers: 'down 执行完之后，仍存在 up 之前没有的表 / 列 / 索引 / 约束 / 枚举',
    fix: '在 down 里补上对应的 DROP；注意「删表会连带删索引」这类级联关系',
  },
  {
    id: 'RP003',
    name: 'MISSING_OBJECT',
    severity: 'error',
    title: '回滚后对象缺失',
    triggers: 'down 执行完之后，up 之前存在的对象消失了（典型：down 多删了一步）',
    fix: '删掉 down 里多余的 DROP，或把被误删的对象按原定义重建',
  },
  {
    id: 'RP004',
    name: 'ALTERED_OBJECT',
    severity: 'error',
    title: '回滚后定义被改写',
    triggers: '对象还在，但类型 / 可空性 / 默认值 / 唯一性 / 枚举值等属性与 up 之前不同',
    fix: 'down 要把属性改回原值，而不是只把对象名补回来',
  },
  {
    id: 'RP005',
    name: 'OPAQUE_STATEMENT',
    severity: 'info',
    title: '语句无法建模',
    triggers: '出现支持子集之外的 DDL（函数 / 触发器 / 视图 / 策略 / DO 块 / 未知语句）',
    fix: '把该对象移出被验证的迁移，或用 --ignore-opaque 显式接受「这部分没验证」',
  },
  {
    id: 'RP006',
    name: 'DATA_LOSS',
    severity: 'warn',
    title: '回滚能还原结构，但还原不了数据',
    triggers: 'up 里出现 DROP COLUMN / DROP TABLE / 改类型 / TRUNCATE / INSERT / UPDATE / DELETE',
    fix: '结构可逆 ≠ 数据可逆。要么先备份，要么在 down 里明确报错而不是静默销毁；用 --fail-on-data-loss 把它变成硬门禁',
  },
  {
    id: 'RP007',
    name: 'UNKNOWN_OBJECT',
    severity: 'info',
    title: '引用了模型外的对象',
    triggers: '语句操作的表 / 列 / 枚举不在当前模型里（未提供 --base 时的历史对象）',
    fix: '这是「跳过」而不是「通过」：提供 --base 基线后，同一处会升级为 RP008',
  },
  {
    id: 'RP008',
    name: 'APPLY_CONFLICT',
    severity: 'error',
    title: '在已知模型下这条迁移跑不通',
    triggers: '加已存在的列、删不存在的列、改不存在的列、重复建索引、重命名撞名、索引引用不存在的列',
    fix: '迁移之间对同一对象的假设不一致（常见于两个 PR 并发修改同一张表），按当前顺序执行会直接报错',
  },
];

export const RULES_BY_ID = new Map(RULES.map((r) => [r.id, r]));

/** 退出码语义：数据问题与用法问题、证据不足必须分开。 */
export const EXIT_CODES = {
  OK: 0,
  FINDINGS: 1,
  USAGE: 2,
  UNVERIFIABLE: 3,
};

export const VERDICTS = {
  REVERSIBLE: 'REVERSIBLE',
  DATA_LOSS: 'REVERSIBLE_WITH_DATA_LOSS',
  IRREVERSIBLE: 'IRREVERSIBLE',
  BROKEN: 'BROKEN',
  UNVERIFIABLE: 'UNVERIFIABLE',
};

export const VERDICT_LABELS = {
  [VERDICTS.REVERSIBLE]: '可回滚',
  [VERDICTS.DATA_LOSS]: '可回滚（数据不可恢复）',
  [VERDICTS.IRREVERSIBLE]: '不可回滚',
  [VERDICTS.BROKEN]: '跑不通',
  [VERDICTS.UNVERIFIABLE]: '不可验证',
};

/** 判定优先级：确定的错 > 无法验证 > 有代价的可逆 > 干净。 */
export const VERDICT_ORDER = ['BROKEN', 'IRREVERSIBLE', 'UNVERIFIABLE', 'DATA_LOSS', 'REVERSIBLE'];
