// 词片约束编译：对目标给出的每个候选词片做试跑，产出结构化掩码。
//
// 关键约定：
//   字面片按完整字节序列试跑，而非只看首字节——横跨引号、控制符或下一字段边界
//   的词片必须整段可被某个前沿状态消费才算允许。
//   半个 UTF-8 字符（如 e8）不是错误：它停放在字节帧上，pending>0，等下一片续字节。
//   STOP 是独立控制片，不带字节，仅当存在可完结状态时允许。
//   跨字段失败（dyn 剪枝、check 不满足）与字符失败分别归类。

import { CATEGORY, rejection } from './errors.mjs';

// 在解析器克隆上推进一段字节，返回逐字节结果与最终状态。
function tryBytes(parser, bytes) {
  const probe = parser.clone();
  const trace = [];
  for (let i = 0; i < bytes.length; i++) {
    const before = probe.frontier.length;
    const result = probe.advance(bytes[i]);
    if (!result.ok) {
      // 判定拒绝类别：前沿是因跨字段剪枝而空，还是字符无帧可消费。
      const crossField = result.reasons && result.reasons.length > 0;
      trace.push({
        offset: i,
        byte: bytes[i],
        ok: false,
        category: crossField ? CATEGORY.CROSS_FIELD : CATEGORY.CHARACTER,
        reasons: result.reasons,
      });
      return { ok: false, failedAt: i, trace, probe };
    }
    trace.push({ offset: i, byte: bytes[i], ok: true, statesBefore: before });
  }
  return { ok: true, trace, probe };
}

export class ConstraintCompiler {
  constructor(parser, { controlTokens = ['STOP'] } = {}) {
    this.parser = parser;
    this.controlTokens = new Set(controlTokens);
  }

  // 评估单个词片。vocabEntry: { id, bytes: Buffer|null, control?: string }
  evaluate(entry, budgetState = null) {
    if (entry.control || this.controlTokens.has(entry.id)) {
      return this.#evaluateStop(entry);
    }
    if (!entry.bytes || entry.bytes.length === 0) {
      return {
        id: entry.id,
        allowed: false,
        rejection: rejection(
          CATEGORY.TERMINATION,
          'empty-token',
          `词片 ${entry.id} 没有可消费字节`,
        ),
      };
    }

    const trial = tryBytes(this.parser, entry.bytes);
    if (!trial.ok) {
      const first = trial.trace.find(t => !t.ok);
      return {
        id: entry.id,
        allowed: false,
        rejection: rejection(
          first.category,
          first.category === CATEGORY.CROSS_FIELD ? 'cross-field-violation' : 'illegal-byte',
          first.category === CATEGORY.CROSS_FIELD
            ? `词片 ${entry.id} 在偏移 ${first.offset} 消耗字节后违反跨字段条件`
            : `词片 ${entry.id} 在偏移 ${first.offset} 的字节 0x${first.byte.toString(16).padStart(2, '0')} 无法被任何活动状态消费`,
          { offset: first.offset, reasons: first.reasons ?? [] },
        ),
        trace: trial.trace,
      };
    }

    // 词片整体可消费：再检查可达性（仍有通向闭合的路径）与预算。
    const reach = trial.probe.reachability();
    if (!reach.viable) {
      const hasCrossField = reach.allReasons.length > 0;
      return {
        id: entry.id,
        allowed: false,
        rejection: rejection(
          hasCrossField ? CATEGORY.CROSS_FIELD : CATEGORY.TERMINATION,
          hasCrossField ? 'cross-field-dead-end' : 'unfinishable-state',
          hasCrossField
            ? `词片 ${entry.id} 后所有分支都违反跨字段条件，无可达闭合状态`
            : `词片 ${entry.id} 之后没有任何状态可以到达闭合文档`,
          { reasons: reach.allReasons },
        ),
        trace: trial.trace,
      };
    }
    if (budgetState && !budgetState.canAfford(entry.bytes.length, trial.probe)) {
      return {
        id: entry.id,
        allowed: false,
        rejection: rejection(
          CATEGORY.BUDGET,
          'budget-exceeded',
          `词片 ${entry.id} 后剩余预算不足以到达可结束状态`,
          budgetState.describe(entry.bytes.length, trial.probe),
        ),
        trace: trial.trace,
      };
    }
    return {
      id: entry.id,
      allowed: true,
      trace: trial.trace,
      resultingLiveness: {
        reachable: true,
        completableNow: trial.probe.accepted,
        stateCount: trial.probe.frontier.length,
        accepted: trial.probe.accepted,
        pendingChar: trial.probe.hasPendingChar,
      },
    };
  }

  #evaluateStop(entry) {
    const liveness = this.parser.liveness();
    const halfChar = this.parser.hasPendingChar;
    if (halfChar) {
      return {
        id: entry.id,
        allowed: false,
        rejection: rejection(
          CATEGORY.TERMINATION,
          'stop-inside-multibyte',
          '文档停在 UTF-8 多字节字符中间，不能结束',
        ),
      };
    }
    if (!this.parser.accepted) {
      return {
        id: entry.id,
        allowed: false,
        rejection: rejection(
          CATEGORY.TERMINATION,
          'stop-before-complete',
          '文档尚未闭合，停止信号不能当作普通文本收尾',
          { reasons: liveness.allReasons },
        ),
      };
    }
    return {
      id: entry.id,
      allowed: true,
      control: 'stop',
      resultingLiveness: { completable: true, stateCount: this.parser.acceptingStates.length, accepted: true },
    };
  }

  // 编译一整张候选表：每一步可换一组候选。
  compileMask(entries, budgetState = null) {
    const results = entries.map(e => this.evaluate(e, budgetState));
    return {
      allowed: results.filter(r => r.allowed).map(r => r.id),
      rejected: results.filter(r => !r.allowed).map(r => ({ id: r.id, ...r.rejection })),
      results,
      canStop: results.some(r => r.allowed && r.control === 'stop'),
      // 不提前停：只要仍有可继续的字面片，引擎就不把停止当作唯一出路。
      mustStop: results.some(r => r.allowed && r.control === 'stop')
        && !results.some(r => r.allowed && !r.control),
    };
  }
}

// 词片预算：按候选词片计数（控制停止不计），同时可选字节预算。
export class TokenBudget {
  constructor(maxTokens = Infinity, maxBytes = Infinity) {
    this.maxTokens = maxTokens;
    this.maxBytes = maxBytes;
    this.usedTokens = 0;
    this.usedBytes = 0;
  }

  noteToken(bytes) {
    this.usedTokens++;
    this.usedBytes += bytes.length;
  }

  // 最小收尾字节数：可完结状态栈中剩余的非空字节帧下界。
  minClosingBytes(parser) {
    let min = Infinity;
    for (const s of parser.frontier) {
      if (s.pending > 0) continue;
      let count = 0;
      for (const frame of s.stack) {
        if (frame.kind === 'b') count++;
      }
      min = Math.min(min, count);
    }
    return min === Infinity ? 0 : min;
  }

  canAfford(incomingBytes, probe) {
    if (this.usedTokens + 1 > this.maxTokens) return false;
    const need = this.minClosingBytes(probe);
    if (this.usedBytes + incomingBytes + need > this.maxBytes) return false;
    return true;
  }

  describe(incomingBytes, probe) {
    return {
      usedTokens: this.usedTokens,
      maxTokens: this.maxTokens,
      usedBytes: this.usedBytes,
      maxBytes: this.maxBytes,
      incomingBytes,
      minClosingBytes: this.minClosingBytes(probe),
    };
  }
}
