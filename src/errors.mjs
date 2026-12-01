// 统一的拒绝类别。词片级拒绝与引擎级错误都使用这四类，便于复跑时逐条查询。
export const CATEGORY = Object.freeze({
  CHARACTER: 'character', // 字节无法被任何活动状态消费：非法 UTF-8、引号/转义不符等
  CROSS_FIELD: 'cross-field', // 字节可消费，但消费后违反依赖字段形状或跨字段条件
  BUDGET: 'budget', // 结构合法但词片预算不足
  TERMINATION: 'termination', // 状态无法完结、未闭合文档上请求停止、断点不相容等
});

export class EngineError extends Error {
  constructor(category, code, message, extra = {}) {
    super(message);
    this.name = 'EngineError';
    this.category = category;
    this.code = code;
    Object.assign(this, extra);
  }
}

export class DslError extends Error {
  constructor(message, line) {
    super(line == null ? message : `${message}（第 ${line} 行）`);
    this.name = 'DslError';
    this.line = line;
  }
}

export function rejection(category, code, message, extra = {}) {
  return { category, code, message, ...extra };
}
