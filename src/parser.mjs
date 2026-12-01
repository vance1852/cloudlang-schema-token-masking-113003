// 本地增量下推解析器。
//
// 一个前沿（frontier）含多个并行状态，对应文法中尚未被字节决定的选择
// （可选字段、字面量分支、字符串体重复等）。每个状态持有：
//   stack   显式帧栈；栈顶为 b 帧时“停放”等待字节，其余帧在闭包期消解
//   pending 未完成 UTF-8 字符还欠的续字节数；半个字符即表现为 pending>0
//   out     已确认字节
//   fields  已闭合字段的值（跨字段 dyn/check 的依据）
//   marks   字段开放时在 out 中的起点
//   reasons 被剪枝分支留下的跨字段失败原因（用于区分空分支与终止错误）
//
// 字节帧消费字节后立即重跑闭包，因此每个外部可见状态都是闭包后的。

import * as U from './utf8.mjs';

let stateCounter = 0;

// 可空重复项的安全上限：到达后只允许退出，防止空循环状态无限膨胀。
export const REP_ROUND_CAP = 4096;

function cloneState(s) {
  return {
    id: `s${stateCounter++}`,
    stack: s.stack.map(f => ({ ...f })),
    pending: s.pending,
    out: s.out.slice(),
    fields: { ...s.fields },
    marks: { ...s.marks },
    reasons: s.reasons.slice(),
    events: s.events.slice(),
  };
}

function stateKey(s) {
  const stackKey = s.stack
    .map(f => (f.kind === 'seq' || f.kind === 'rep')
      ? `${f.nodeId}@${f.idx}/${f.rounds}`
      : f.nodeId)
    .join('|');
  const fieldKey = Object.keys(s.fields).sort().map(k => `${k}=${JSON.stringify(s.fields[k])}`).join(',');
  return `${stackKey}#${s.pending}#${fieldKey}`;
}

// ---- 闭包：消解所有非字节帧 ----

function closure(rawState, parser, sink, seen) {
  const nodes = parser.nodes;
  const worklist = [rawState];
  while (worklist.length) {
    const s = worklist.pop();
    const key = stateKey(s);
    if (seen.has(key)) continue;
    seen.add(key);

    let dead = false;
    while (s.stack.length && s.stack[s.stack.length - 1].kind !== 'b') {
      const frame = s.stack[s.stack.length - 1];

      if (frame.kind === 'seq') {
        const n = nodes.get(frame.nodeId);
        if (frame.idx >= n.items.length) {
          s.stack.pop();
          continue;
        }
        const nextIdx = frame.idx;
        frame.idx++; // 父序列先推进；子项在新栈顶消解
        pushNode(s, n.items[nextIdx], nodes);
      } else if (frame.kind === 'rep') {
        const n = nodes.get(frame.nodeId);
        if (frame.idx < frame.rounds) {
          // 强制/已选择的轮次：展开 item。
          frame.idx++;
          pushNode(s, n.item, nodes);
        } else if (frame.rounds < REP_ROUND_CAP) {
          // 轮次满足后仍可“再来一轮”或“退出”：退出在当前状态，续轮克隆入队。
          const forked = cloneState(s);
          const repFrame = forked.stack[forked.stack.length - 1];
          repFrame.rounds++;
          repFrame.idx = 0;
          worklist.push(forked);
          s.stack.pop();
        } else {
          s.stack.pop(); // 触达安全上限，只保留退出路径
        }
      } else if (frame.kind === 'alt') {
        const n = nodes.get(frame.nodeId);
        // 首个分支在当前状态展开，其余分支克隆入队。
        for (let i = n.branches.length - 1; i >= 1; i--) {
          const forked = cloneState(s);
          forked.stack.pop();
          pushNode(forked, n.branches[i], nodes);
          worklist.push(forked);
        }
        s.stack.pop();
        pushNode(s, n.branches[0], nodes);
      } else if (frame.kind === 'dyn') {
        const n = nodes.get(frame.nodeId);
        s.stack.pop();
        const result = n.resolve({ fields: s.fields, out: s.out });
        const chosen = result.choice != null ? n.choices?.[result.choice] : null;
        if (result.fail || chosen === null || chosen === undefined) {
          s.reasons.push({ nodeId: n.id, label: n.label, reason: result.fail ?? { unspecified: true } });
          dead = true; // 依赖形状无可继续分支：杀死该状态
          break;
        }
        pushNode(s, chosen, nodes);
      } else if (frame.kind === 'check') {
        const n = nodes.get(frame.nodeId);
        s.stack.pop();
        const verdict = n.predicate({ fields: s.fields, out: s.out });
        if (!verdict.ok) {
          s.reasons.push({ nodeId: n.id, label: n.label, reason: verdict.reason });
          dead = true; // 跨字段条件不成立：剪枝该状态
          break;
        }
      } else if (frame.kind === 'mark') {
        const n = nodes.get(frame.nodeId);
        s.stack.pop();
        applyMark(s, n.event);
      }
    }
    if (!dead) sink.push(s);
  }
}

function pushNode(s, node, nodes) {
  switch (node.k) {
    case 'b':
      s.stack.push({ kind: 'b', nodeId: node.id });
      break;
    case 'seq':
      s.stack.push({ kind: 'seq', nodeId: node.id, idx: 0 });
      break;
    case 'rep':
      s.stack.push({ kind: 'rep', nodeId: node.id, idx: 0, rounds: node.min });
      break;
    case 'alt':
      s.stack.push({ kind: 'alt', nodeId: node.id });
      break;
    case 'dyn':
    case 'check':
    case 'mark':
      s.stack.push({ kind: node.k, nodeId: node.id });
      break;
    default:
      throw new Error('未知文法节点 ' + node.k);
  }
}

// 从预建 choices 中解析 dyn 当前应展开的节点；失败返回 null。
function resolveDyn(n, ctx) {
  const r = n.resolve(ctx);
  if (r.fail || r.choice == null) return null;
  return n.choices?.[r.choice] ?? null;
}

function applyMark(s, event) {
  s.events.push({ ...event, at: s.out.length });
  if (event.type === 'field-open') {
    s.marks[event.field] = s.out.length;
  } else if (event.type === 'field-close') {
    const start = s.marks[event.field];
    const raw = Buffer.from(s.out.slice(start)).toString('utf8');
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
    s.fields[event.field] = value;
    delete s.marks[event.field];
  }
}

function indexNodes(root, map = new Map()) {
  if (map.has(root.id)) return map;
  map.set(root.id, root);
  switch (root.k) {
    case 'seq':
      root.items.forEach(n => indexNodes(n, map));
      break;
    case 'alt':
      root.branches.forEach(n => indexNodes(n, map));
      break;
    case 'rep':
      indexNodes(root.item, map);
      break;
    case 'dyn':
      // 预建 choices 中的节点也要进索引，运行时才能按 nodeId 找到。
      if (root.choices) {
        for (const chosen of Object.values(root.choices)) {
          if (chosen) indexNodes(chosen, map);
        }
      }
      break;
    case 'b':
    case 'check':
    case 'mark':
      break;
  }
  return map;
}

export class IncrementalParser {
  constructor(root) {
    this.root = root;
    this.nodes = indexNodes(root);
    this.frontier = [];
    this.#seed();
  }

  #seed(states = null) {
    const sink = [];
    const seen = new Set();
    if (states === null) {
      const s = {
        id: `s${stateCounter++}`,
        stack: [],
        pending: 0,
        out: [],
        fields: {},
        marks: {},
        reasons: [],
        events: [],
      };
      pushNode(s, this.root, this.nodes);
      closure(s, this, sink, seen);
    } else {
      for (const s of states) closure(s, this, sink, seen);
    }
    this.frontier = this.#dedupe(sink);
  }

  #dedupe(states) {
    const map = new Map();
    for (const s of states) {
      const key = stateKey(s);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, s);
      } else if (s.reasons.length > existing.reasons.length) {
        map.set(key, s);
      }
    }
    return [...map.values()];
  }

  get states() {
    return this.frontier;
  }

  // 共享不可变文法节点，复制全部前沿状态，供词片试跑隔离使用。
  clone() {
    const copy = new IncrementalParser(this.root);
    copy.nodes = this.nodes;
    copy.frontier = this.frontier.map(s => ({
      ...s,
      stack: s.stack.map(f => ({ ...f })),
      out: s.out.slice(),
      fields: { ...s.fields },
      marks: { ...s.marks },
      reasons: s.reasons.slice(),
      events: s.events.slice(),
    }));
    return copy;
  }

  get accepted() {
    return this.frontier.some(s => s.stack.length === 0 && s.pending === 0);
  }

  get acceptingStates() {
    return this.frontier.filter(s => s.stack.length === 0 && s.pending === 0);
  }

  get hasPendingChar() {
    return this.frontier.some(s => s.pending > 0);
  }

  // 推进单个字节；返回是否至少有一个状态存活。
  advance(byte) {
    const next = [];
    const seen = new Set();
    const prunedThisStep = [];
    for (const s0 of this.frontier) {
      if (s0.stack.length === 0) continue; // 已接受状态不再消费
      const frame = s0.stack[s0.stack.length - 1];
      if (frame.kind !== 'b' || !U.contains(this.nodes.get(frame.nodeId).mask, byte)) {
        continue;
      }
      const s = cloneState(s0);
      s.stack.pop();
      s.out.push(byte);
      s.pending = U.nextPending(s.pending, byte);
      const before = s.reasons.length;
      closure(s, this, next, seen);
      // 只统计本次闭包新增的剪枝原因，避免历史原因污染分类。
      if (s.reasons.length > before) prunedThisStep.push(...s.reasons.slice(before));
    }
    this.lastPruned = prunedThisStep;
    if (next.length === 0) {
      return { ok: false, reasons: prunedThisStep };
    }
    this.frontier = this.#dedupe(next);
    return { ok: true, states: this.frontier };
  }

  // 活性分析：该状态是否存在一条到达接受（栈空、pending 归零）的路径。
  // dyn/check 用当前 ctx 评估；带 visiting 集合防止重复结构无限递归。
  canComplete(state) {
    const ctx = { fields: state.fields };
    const visiting = new Set();

    const nodeNullable = (n0) => {
      if (visiting.has(n0.id)) return true; // 回到自身：rep 可走退出分支
      visiting.add(n0.id);
      let result;
      switch (n0.k) {
        case 'b':
          result = false;
          break;
        case 'seq':
          result = n0.items.every(item => nodeNullable(item));
          break;
        case 'alt':
          result = n0.branches.some(br => nodeNullable(br));
          break;
        case 'rep':
          result = true; // 退出分支总是可空
          break;
        case 'dyn': {
          const chosen = resolveDyn(n0, ctx);
          result = chosen != null && nodeNullable(chosen);
          break;
        }
        case 'check':
          result = n0.predicate(ctx).ok === true;
          break;
        case 'mark':
          result = true;
          break;
        default:
          result = false;
      }
      visiting.delete(n0.id);
      return result;
    };

    const frameNullable = (frame) => {
      const n = this.nodes.get(frame.nodeId);
      switch (frame.kind) {
        case 'b':
          return false; // 停放的字节帧必须消费一个字节
        case 'seq': {
          for (let i = frame.idx; i < n.items.length; i++) {
            if (!nodeNullable(n.items[i])) return false;
          }
          return true;
        }
        case 'rep':
          return true; // 退出分支
        case 'alt':
          return n.branches.some(br => nodeNullable(br));
        case 'dyn': {
          const chosen = resolveDyn(n, ctx);
          return chosen != null && nodeNullable(chosen);
        }
        case 'check':
          return n.predicate(ctx).ok === true;
        case 'mark':
          return true;
        default:
          return false;
      }
    };

    if (state.pending > 0) return false; // 半个 UTF-8 字符不可能直接完结
    for (let i = state.stack.length - 1; i >= 0; i--) {
      if (!frameNullable(state.stack[i])) return false;
    }
    return true;
  }

  // 前沿中是否存在可完结状态；附带失败原因汇总。
  liveness() {
    const live = [];
    const blocked = [];
    for (const s of this.frontier) {
      if (this.canComplete(s)) live.push(s);
      else blocked.push(s);
    }
    return {
      live,
      blocked,
      completable: live.length > 0,
      allReasons: blocked.flatMap(s => s.reasons),
    };
  }

  // 可达性：该状态是否存在一条“经过若干后续字节”到达接受的路径。
  // 与 canComplete 的区别：可完结要求零追加字节（用于 STOP 判定）；
  // 可达允许继续消费字节（用于中间词片放行），只排除真正的死状态。
  // 闭包已经剪枝掉当前 ctx 下失败的 check/dyn；这里额外处理
  // 依赖尚未闭合字段的 dyn：依赖未就绪时视为仍有出路。
  isReachable(state) {
    if (state.pending > 0) {
      // 半个字符：只要还能补续字节（字节帧在更上层）就仍有出路。
      if (state.stack.some(f => f.kind === 'b')) return true;
      return false;
    }
    const ctx = { fields: state.fields };
    const visiting = new Set();

    const nodeProductive = (n0) => {
      if (visiting.has(n0.id)) return true; // rep 回边：可继续或退出
      visiting.add(n0.id);
      let result;
      switch (n0.k) {
        case 'b':
        case 'mark':
          result = true;
          break;
        case 'seq':
          result = n0.items.some(item => nodeProductive(item));
          break;
        case 'alt':
          result = n0.branches.some(br => nodeProductive(br));
          break;
        case 'rep':
          result = true; // 至少可退出；item 也可继续
          break;
        case 'dyn': {
          const depsReady = (n0.dependsOn ?? []).every(
            dep => Object.prototype.hasOwnProperty.call(ctx.fields, dep),
          );
          if (!depsReady) { result = true; break; } // 等依赖字段闭合后再决定
          const chosen = resolveDyn(n0, ctx);
          result = chosen != null && nodeProductive(chosen);
          break;
        }
        case 'check':
          // 当前 ctx 下的失败 check 在闭包期已被剪枝，留在栈上的视为可通过。
          result = n0.predicate(ctx).ok === true;
          break;
        default:
          result = false;
      }
      visiting.delete(n0.id);
      return result;
    };

    const frameProductive = (frame) => {
      const n = this.nodes.get(frame.nodeId);
      switch (frame.kind) {
        case 'b':
          return true; // 可再消费字节
        case 'seq':
          return n.items.slice(frame.idx).some(item => nodeProductive(item));
        case 'rep':
          return true;
        case 'alt':
          return n.branches.some(br => nodeProductive(br));
        case 'dyn': {
          const depsReady = (n.dependsOn ?? []).every(
            dep => Object.prototype.hasOwnProperty.call(ctx.fields, dep),
          );
          if (!depsReady) return true;
          const chosen = resolveDyn(n, ctx);
          return chosen != null && nodeProductive(chosen);
        }
        case 'check':
          return n.predicate(ctx).ok === true;
        case 'mark':
          return true;
        default:
          return false;
      }
    };

    if (state.stack.length === 0) return true; // 已接受
    return state.stack.some(frameProductive);
  }

  // 前沿中是否至少一个状态仍有通向闭合文档的路径。
  reachability() {
    const reachable = this.frontier.filter(s => this.isReachable(s));
    return {
      reachable,
      dead: this.frontier.filter(s => !this.isReachable(s)),
      viable: reachable.length > 0,
      allReasons: this.frontier.flatMap(s => s.reasons),
    };
  }

  // 所有前沿状态一致认定已闭合的字段（可提交给本地接收者的共享事实）。
  committedFields() {
    let common = null;
    for (const s of this.frontier) {
      const snapshot = { ...s.fields };
      if (common === null) {
        common = snapshot;
      } else {
        for (const k of Object.keys(common)) {
          if (!(k in snapshot) || JSON.stringify(snapshot[k]) !== JSON.stringify(common[k])) {
            delete common[k];
          }
        }
      }
    }
    return common ?? {};
  }

  // 各状态字段的并集（仍有候选分歧、须等后文的字段）。
  pendingFields() {
    const merged = {};
    for (const s of this.frontier) {
      for (const [k, v] of Object.entries(s.fields)) {
        if (!(k in merged)) merged[k] = new Set();
        merged[k].add(JSON.stringify(v));
      }
    }
    const out = {};
    for (const [k, vals] of Object.entries(merged)) {
      out[k] = [...vals].map(v => JSON.parse(v));
    }
    return out;
  }

  outputBytes() {
    // 所有存活状态共享同一已确认字节前缀。
    return Buffer.from(this.frontier[0]?.out ?? []);
  }

  // ---- 断点：只允许字节对齐、无半字符的位置 ----

  checkpoint() {
    if (this.frontier.some(s => s.pending > 0)) return null;
    const bytes = this.outputBytes();
    return {
      version: 1,
      byteLength: bytes.length,
      outputHex: bytes.toString('hex'),
      states: this.frontier.map(s => ({
        stack: s.stack.map(f => ({ ...f })),
        fields: s.fields,
        events: s.events,
      })),
    };
  }

  restore(cp) {
    const outBytes = Buffer.from(cp.outputHex, 'hex').toJSON().data;
    const states = cp.states.map(st => ({
      id: `s${stateCounter++}`,
      stack: st.stack.map(f => ({ ...f })),
      pending: 0,
      out: outBytes.slice(),
      fields: { ...st.fields },
      marks: {},
      reasons: [],
      events: st.events.map(e => ({ ...e })),
    }));
    for (const s of states) {
      for (const f of s.stack) {
        if (!this.nodes.has(f.nodeId)) {
          const err = new Error('断点引用了当前文法中不存在的节点');
          err.code = 'checkpoint-incompatible';
          throw err;
        }
      }
    }
    this.#seed(states);
    return this.frontier;
  }
}
