/** 用法 / 输入错误：退出码 2。与「发现迁移问题」（退出码 1）严格分开。 */
export class UsageError extends Error {
  constructor(message, hint = '') {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
    this.hint = hint;
  }
}

/** 解析器内部信号：当前语句不在支持子集内 → 上层降级为 opaque（弃权），不抛给用户。 */
export class ParseFail extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ParseFail';
  }
}
