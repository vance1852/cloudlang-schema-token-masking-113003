// 复跑与换配分析。
//
// 给定同一份事件轨迹，可以替换：
//   - 输入语法（另一份表单声明编译出的 grammar）
//   - 词片表（另一目标提供的 tokenBytes）
//   - 合成选择（offers 出现多个允许项时的选择策略）
// 然后完整重放，并产出每个拒绝的类别（character/cross-field/budget/termination）、
// 每步掩码、实际字节产出与最终文档，以及与基线轨迹的分歧点。

import { LocalExecutor, normalizeVocab } from './executor.mjs';
import { CATEGORY } from './errors.mjs';

// 选择策略：first 取允许集合首个；last 取末个；preferStop 能停就停；
// 函数形式 (mask, ctx) => id。
export function choose(strategy) {
  if (typeof strategy === 'function') return strategy;
  return (mask) => {
    const literals = mask.allowed.filter(id => !mask.results.find(r => r.id === id)?.control);
    const stop = mask.allowed.find(id => mask.results.find(r => r.id === id)?.control);
    switch (strategy) {
      case 'last':
        return mask.allowed[mask.allowed.length - 1];
      case 'preferStop':
        return stop ?? literals[0];
      case 'avoidStop':
        return literals[0] ?? stop;
      case 'first':
      default:
        return mask.allowed[0];
    }
  };
}

export class ReplayRunner {
  constructor(grammar, { vocab, maxTokens = Infinity, maxBytes = Infinity, controlTokens = ['STOP'], receiver = null } = {}) {
    this.grammar = grammar;
    this.vocab = vocab;
    this.options = { maxTokens, maxBytes, controlTokens, receiver };
  }

  // events: 归一后的 offers/selected/stop 序列。
  run(events, strategy = 'first') {
    const executor = new LocalExecutor(this.grammar, {
      ...this.options,
      vocab: this.vocab,
    });
    const pick = choose(strategy);
    const log = [];
    let divergence = null;
    let fatal = null;

    const recordDivergence = (step, expected, actual) => {
      if (divergence === null) divergence = { step, expected, actual };
    };

    for (const ev of events) {
      if (ev.kind === 'offers') {
        const mask = executor.offer(ev.ids);
        const entry = {
          step: mask.step,
          offered: ev.ids,
          allowed: mask.allowed,
          rejected: mask.rejected.map(r => ({
            id: r.id,
            category: r.category,
            code: r.code,
            message: r.message,
          })),
          canStop: mask.canStop,
          mustStop: mask.mustStop,
        };
        log.push(entry);
      } else if (ev.kind === 'selected' || ev.kind === 'stream') {
        const lastOffer = [...log].reverse().find(l => l.offered);
        const chosen = pick(lastOffer ? {
          ...lastOffer,
          results: executor.history.at(-1)?.mask?.results ?? [],
        } : { allowed: [], results: [] });
        if (chosen !== undefined && chosen !== ev.id) {
          recordDivergence(executor.step, ev.id, chosen);
        }
        const target = chosen ?? ev.id;
        try {
          const progress = executor.select(target);
          log.push({ kind: 'selected', id: target, outputHex: progress.output.toString('hex') });
        } catch (err) {
          fatal = fatal ?? { at: executor.step, id: target, error: serialize(err) };
          log.push({ kind: 'error', id: target, error: serialize(err) });
          break;
        }
      } else if (ev.kind === 'stop') {
        try {
          const result = executor.stop(ev.id);
          log.push({ kind: 'stopped', result: compactResult(result) });
        } catch (err) {
          fatal = fatal ?? { at: executor.step, id: ev.id, error: serialize(err) };
          log.push({ kind: 'stop-error', error: serialize(err) });
        }
      }
    }

    let result;
    try {
      result = executor.result();
    } catch (err) {
      result = { error: serialize(err) };
    }
    return {
      grammarHash: this.grammar.hash,
      strategy: typeof strategy === 'string' ? strategy : 'custom',
      log,
      divergence,
      fatal,
      result: compactResult(result),
      rejections: this.#collectRejections(log),
    };
  }

  // 跨配置对比：基线复跑结果与替换配置的复跑结果。
  compare(events, variants) {
    const reports = {};
    for (const [name, cfg] of Object.entries(variants)) {
      const runner = new ReplayRunner(cfg.grammar ?? this.grammar, {
        vocab: cfg.vocab ?? this.vocab,
        maxTokens: cfg.maxTokens ?? this.options.maxTokens,
        maxBytes: cfg.maxBytes ?? this.options.maxBytes,
        controlTokens: cfg.controlTokens ?? this.options.controlTokens,
      });
      reports[name] = runner.run(events, cfg.strategy ?? 'first');
    }
    return reports;
  }

  #collectRejections(log) {
    const byCategory = Object.fromEntries(Object.values(CATEGORY).map(c => [c, []]));
    for (const entry of log) {
      if (entry.rejected) {
        for (const r of entry.rejected) {
          (byCategory[r.category] ??= []).push({ step: entry.step, ...r });
        }
      }
      if (entry.error) {
        (byCategory[entry.error.category] ??= []).push({ step: entry.step, id: entry.id, ...entry.error });
      }
    }
    return byCategory;
  }
}

function compactResult(result) {
  return {
    finished: result.finished,
    accepted: result.accepted,
    document: result.document,
    outputHex: result.outputHex,
    committed: result.committed,
    pendingFields: result.pendingFields,
    frontierSize: result.frontierSize,
  };
}

function serialize(err) {
  return {
    category: err.category,
    code: err.code,
    message: err.message,
    ...(err.details ? { details: err.details } : {}),
  };
}

export { normalizeVocab };
