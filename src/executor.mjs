// 本地增量执行器：推理外壳每一步交给它一组候选词片，它返回约束掩码；
// 生成端回传 selected / stream / stop 事件后推进状态，并把已可提交的字段
// 交给本地接收者。支持部分状态缓存（断点）与中途更换词片集合。

import { EventEmitter } from 'node:events';
import { CATEGORY, EngineError, rejection } from './errors.mjs';
import { IncrementalParser } from './parser.mjs';
import { ConstraintCompiler, TokenBudget } from './constraint.mjs';

// 归一目标提供的词片表：{ id: hex } 或 [{ id, bytes|hex, control }]。
export function normalizeVocab(table, controlTokens = ['STOP']) {
  const entries = [];
  const push = (id, value, control = false) => {
    if (control || controlTokens.includes(id)) {
      entries.push({ id, bytes: null, control: true });
    } else if (Buffer.isBuffer(value)) {
      entries.push({ id, bytes: Buffer.from(value) });
    } else if (typeof value === 'string') {
      entries.push({ id, bytes: Buffer.from(value, 'hex') });
    } else if (value && typeof value === 'object' && value.bytes) {
      entries.push({
        id,
        bytes: Buffer.isBuffer(value.bytes) ? Buffer.from(value.bytes) : Buffer.from(value.bytes, value.encoding ?? 'hex'),
      });
    }
  };
  if (Array.isArray(table)) {
    for (const item of table) push(item.id, item.bytes ?? item.hex, item.control);
  } else {
    for (const [id, value] of Object.entries(table)) push(id, value);
  }
  return entries;
}

export class LocalExecutor extends EventEmitter {
  constructor(grammar, options = {}) {
    super();
    this.grammar = grammar;
    this.parser = new IncrementalParser(grammar.root);
    this.controlTokens = options.controlTokens ?? ['STOP'];
    this.constraint = new ConstraintCompiler(this.parser, { controlTokens: this.controlTokens });
    this.budget = new TokenBudget(options.maxTokens ?? Infinity, options.maxBytes ?? Infinity);
    this.vocab = options.vocab ? normalizeVocab(options.vocab, this.controlTokens) : [];
    this.step = 0;
    this.finished = false;
    this.stopReason = null;
    this.committed = {}; // 已交给接收者的共享事实
    this.history = []; // 每步的掩码与选择，供复跑与审计
    this.receiver = options.receiver ?? null;
  }

  // 每一步可更换候选集合；返回与 offers 同构的结构化掩码。
  offer(idsOrEntries, vocabOverride = null) {
    if (this.finished) {
      return {
        allowed: [],
        rejected: idsOrEntries.map(id => ({
          id: typeof id === 'string' ? id : id.id,
          ...rejection(CATEGORY.TERMINATION, 'session-finished', '执行已结束，不再接受候选'),
        })),
        results: [],
        canStop: false,
        mustStop: false,
      };
    }
    const vocab = vocabOverride
      ? normalizeVocab(vocabOverride, this.controlTokens)
      : this.#resolveEntries(idsOrEntries);
    const mask = this.constraint.compileMask(vocab, this.budget);
    mask.step = this.step;
    mask.vocabIds = vocab.map(e => e.id);
    this.history.push({ step: this.step, kind: 'offers', vocab: vocab.map(e => ({ ...e, bytes: e.bytes ? e.bytes.toString('hex') : null })), mask });
    this.step++;
    return mask;
  }

  #resolveEntries(idsOrEntries) {
    const byId = new Map(this.vocab.map(e => [e.id, e]));
    return idsOrEntries.map(item => {
      const id = typeof item === 'string' ? item : item.id;
      const entry = byId.get(id);
      if (!entry) {
        return { id, bytes: null, unknown: true };
      }
      return entry;
    });
  }

  // 生成端选定一个词片（字面片推进；控制片结束）。
  select(id) {
    if (this.finished) throw new EngineError(CATEGORY.TERMINATION, 'session-finished', '执行已结束');
    const entry = this.vocab.find(e => e.id === id)
      ?? this.#lastOfferEntry(id);
    if (!entry || entry.unknown) {
      throw new EngineError(CATEGORY.TERMINATION, 'unknown-token', `当前词片集合中没有 ${id}`);
    }
    if (entry.control) return this.stop(id);

    // 选择前重新试跑，确保与最近一次 offer 的集合相容（集合可能已更换）。
    const verdict = this.constraint.evaluate(entry, this.budget);
    if (!verdict.allowed) {
      throw new EngineError(
        verdict.rejection.category,
        verdict.rejection.code,
        verdict.rejection.message,
        { tokenId: id, details: verdict.rejection },
      );
    }
    for (const byte of entry.bytes) this.parser.advance(byte);
    this.budget.noteToken(entry.bytes);
    this.history.push({ step: this.step, kind: 'selected', id, bytes: entry.bytes.toString('hex') });
    this.#publishCommits();
    return {
      ok: true,
      id,
      output: this.parser.outputBytes(),
      frontierSize: this.parser.frontier.length,
      accepted: this.parser.accepted,
      pendingChar: this.parser.hasPendingChar,
    };
  }

  #lastOfferEntry(id) {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const h = this.history[i];
      if (h.kind === 'offers') {
        const found = h.vocab.find(v => v.id === id);
        if (found) {
          return found.bytes === null
            ? { id, bytes: null, control: true }
            : { id, bytes: Buffer.from(found.bytes, 'hex') };
        }
      }
    }
    return null;
  }

  // 停止事件：只在可完整结束时接受，绝不把未闭合文档错收为成品。
  stop(id = 'STOP') {
    const verdict = this.constraint.evaluate({ id, bytes: null, control: true });
    if (!verdict.allowed) {
      this.history.push({ step: this.step, kind: 'stop-rejected', id, rejection: verdict.rejection });
      throw new EngineError(
        verdict.rejection.category,
        verdict.rejection.code,
        verdict.rejection.message,
        { details: verdict.rejection },
      );
    }
    this.finished = true;
    this.stopReason = 'complete';
    this.history.push({ step: this.step, kind: 'stopped', id });
    this.#publishCommits({ force: true });
    this.emit('finish', this.result());
    return this.result();
  }

  // 预算耗尽且当前不可结束时，由外壳调用以取得结构化终止错误。
  terminate(reason = 'budget-exhausted') {
    const liveness = this.parser.liveness();
    this.finished = true;
    this.stopReason = reason;
    const err = new EngineError(
      liveness.completable ? CATEGORY.BUDGET : CATEGORY.TERMINATION,
      reason,
      liveness.completable
        ? '预算耗尽：仍存在可完结路径但没有剩余词片'
        : '状态无法完结：没有任何候选能导向闭合文档',
      { reasons: liveness.allReasons, output: this.parser.outputBytes() },
    );
    this.history.push({ step: this.step, kind: 'terminated', reason: err });
    this.emit('terminate', err);
    throw err;
  }

  #publishCommits({ force = false } = {}) {
    const shared = this.parser.committedFields();
    const pending = this.parser.pendingFields();
    const fresh = [];
    for (const [key, value] of Object.entries(shared)) {
      if (!(key in this.committed) || JSON.stringify(this.committed[key]) !== JSON.stringify(value)) {
        this.committed[key] = value;
        fresh.push({ field: key, value, shared: true });
      }
    }
    if (fresh.length) {
      this.emit('commit', fresh, this.committed);
      if (this.receiver && typeof this.receiver.onCommit === 'function') {
        this.receiver.onCommit(fresh, this.committed);
      }
    }
    this.emit('progress', {
      committed: { ...this.committed },
      pending, // 仍有候选分歧、须等后文的字段
      output: this.parser.outputBytes(),
      force,
    });
  }

  result() {
    const bytes = this.parser.outputBytes();
    let document = null;
    if (this.finished && this.parser.accepted) {
      try {
        document = JSON.parse(bytes.toString('utf8'));
      } catch {
        document = null;
      }
    }
    return {
      finished: this.finished,
      stopReason: this.stopReason,
      accepted: this.parser.accepted,
      document,
      outputHex: bytes.toString('hex'),
      committed: { ...this.committed },
      pendingFields: this.parser.pendingFields(),
      frontierSize: this.parser.frontier.length,
      steps: this.history.length,
    };
  }

  // ---- 断点与恢复 ----

  checkpoint() {
    const cp = this.parser.checkpoint();
    if (cp === null) {
      throw new EngineError(
        CATEGORY.TERMINATION,
        'checkpoint-inside-multibyte',
        '前沿停在半个 UTF-8 字符上，该字节位置与表单约定不相容，不能断点',
      );
    }
    cp.grammarHash = this.grammar.hash;
    cp.budget = { usedTokens: this.budget.usedTokens, usedBytes: this.budget.usedBytes };
    cp.committed = { ...this.committed };
    return cp;
  }

  restore(cp, { allowGrammar = false } = {}) {
    if (cp.grammarHash !== this.grammar.hash && !allowGrammar) {
      throw new EngineError(
        CATEGORY.TERMINATION,
        'checkpoint-grammar-mismatch',
        '断点来自另一份表单文法，换文法复跑应使用 replay 而非直接恢复',
        { expected: this.grammar.hash, actual: cp.grammarHash },
      );
    }
    this.parser.restore(cp);
    this.budget.usedTokens = cp.budget?.usedTokens ?? 0;
    this.budget.usedBytes = cp.budget?.usedBytes ?? 0;
    this.committed = { ...(cp.committed ?? {}) };
    this.history.push({ step: this.step, kind: 'restored', byteLength: cp.byteLength });
    return this;
  }

  replaceVocab(table) {
    this.vocab = normalizeVocab(table, this.controlTokens);
    return this;
  }
}
