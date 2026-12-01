// 字节级文法 IR 与编译器。
//
// 节点类型：
//   b(byteMask, label)            单字节帧，停放于栈顶等待一个匹配字节
//   seq(items, label)             序列；items 在同一帧内按 idx 推进
//   alt(branches, label)          选择，闭包期分叉
//   rep(min, item)                重复：min==0 可空；min==1 表示至少一次
//   dyn(resolve, label, deps, choices) 依赖当前 ctx 动态选择（编译期预建 choices）
//   check(predicate, label)       跨字段条件；失败的状态在闭包期被剪枝
//   mark(event, label)            语义标记：字段开/闭，闭包期触发不消耗字节
//
// 节点 id 在“单次编译”内唯一且按构建顺序单调递增；同一 schema 重新编译会得到
// 完全一致的 id 序列，因此断点里的 nodeId 可跨编译实例恢复；不同 schema 的编译
// 各自拥有独立计数器，互不污染。

import * as U from './utf8.mjs';
import { DslError } from './errors.mjs';
import { createHash } from 'node:crypto';

// 模块级构造器仅供不需要确定性 id 的临时测试使用。
function makeNodeFactory() {
  let counter = 0;
  return (k, payload) => ({ id: `n${counter++}`, k, ...payload });
}
const moduleNode = makeNodeFactory();

// ---- 字节/字符串片段的纯掩码工具（无状态、无节点） ----

// 字符串体内的普通 ASCII 字符：不含未转义引号、反斜杠与控制字符。
const asciiSimple = U.mask([0x20, 0x21], [0x23, 0x5b], [0x5d, 0x7e]);
const nonAsciiLead = U.union(U.lead2, U.lead3, U.lead4);

function hexDigitMask() {
  return U.mask([0x30, 0x39], [0x41, 0x46], [0x61, 0x66]);
}

export function readPath(ctx, path) {
  let cur = ctx.fields ?? {};
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

function validatePaths(schema) {
  const names = new Set(schema.fields.map(f => f.name));
  const walk = (type, where) => {
    if (type.kind === 'when') {
      if (!names.has(type.cond.path[0])) {
        throw new DslError(`${where} 引用了不存在的字段 ${type.cond.path[0]}`);
      }
      walk(type.thenType, where);
      if (type.elseType.kind !== 'empty') walk(type.elseType, where);
    }
  };
  for (const f of schema.fields) walk(f.type, `字段 ${f.name}`);
  for (const r of schema.requires) {
    if (!names.has(r.path[0])) throw new DslError(`require 引用了不存在的字段 ${r.path[0]}`);
  }
}

// 在一次编译作用域内构建整棵节点树。
function buildGrammar(schema, opts) {
  const node = makeNodeFactory();
  const b = (mask, label = 'byte') => node('b', { mask, label });
  const seq = (items, label = 'seq') => node('seq', { items: items.filter(n => n !== null), label });
  const alt = (branches, label = 'alt') => {
    const flat = branches.filter(n => n !== null);
    if (flat.length === 1) return flat[0];
    return node('alt', { branches: flat, label });
  };
  const rep = (item, min = 0, label = 'rep') => node('rep', { min, item, label });
  const dyn = (resolve, label = 'dyn', dependsOn = [], choices = null) =>
    node('dyn', { resolve, label, dependsOn, choices });
  const check = (predicate, label = 'check') => node('check', { predicate, label });
  const mark = (event, label = 'mark') => node('mark', { event, label });
  const emptyNode = () => seq([], 'empty');

  const literalBytes = (text) => {
    const bytes = Buffer.from(text, 'utf8');
    return seq([...bytes].map(x => b(U.byteMask(x), `lit:${text}`)), `literal:${text}`);
  };

  function unicodeChar() {
    const e0 = seq([b(U.byteMask(0xe0)), b(U.e0Second), b(U.continuation)], 'utf8-e0');
    const ed = seq([b(U.byteMask(0xed)), b(U.edSecond), b(U.continuation)], 'utf8-ed');
    const eMid = seq([
      b(U.minus(U.lead3, U.byteMask(0xe0), U.byteMask(0xed))),
      b(U.eMidSecond),
      b(U.continuation),
    ], 'utf8-e-mid');
    const f0 = seq([b(U.byteMask(0xf0)), b(U.f0Second), b(U.continuation), b(U.continuation)], 'utf8-f0');
    const f4 = seq([b(U.byteMask(0xf4)), b(U.f4Second), b(U.continuation), b(U.continuation)], 'utf8-f4');
    const fMid = seq([
      b(U.minus(U.lead4, U.byteMask(0xf0), U.byteMask(0xf4))),
      b(U.fMidSecond),
      b(U.continuation),
      b(U.continuation),
    ], 'utf8-f-mid');
    const two = seq([b(U.lead2), b(U.continuation)], 'utf8-2');
    return alt([two, e0, ed, eMid, f0, f4, fMid], 'unicode-char');
  }

  function unicodeEscape() {
    const hex = hexDigitMask();
    const one = seq([b(U.byteMask(0x75)), hex, hex, hex, hex], 'uXXXX');
    const high = seq([
      literalBytes('\\uD'),
      alt([
        seq([b(U.byteMask(0x37)), b(U.mask([0x30, 0x39], [0x41, 0x45], [0x61, 0x65]))]),
        b(U.mask([0x38, 0x39], [0x41, 0x42], [0x61, 0x62])),
      ]),
      hex, hex,
    ], 'high-surrogate');
    const low = seq([literalBytes('\\uDC'), hex, hex], 'low-surrogate');
    return alt([one, seq([high, low])], 'escape-u');
  }

  function escapedChar() {
    const simple = b(U.byteMask(0x22, 0x5c, 0x2f, 0x62, 0x66, 0x6e, 0x72, 0x74));
    return seq([b(U.byteMask(0x5c)), alt([simple, unicodeEscape()])], 'escape');
  }

  function jString(fieldName = null) {
    const char = alt([
      b(U.union(asciiSimple, nonAsciiLead), 'ascii-or-lead'),
      escapedChar(),
      unicodeChar(),
    ], 'string-char');
    const body = seq([b(U.byteMask(0x22)), rep(char, 0, 'string-body'), b(U.byteMask(0x22))], 'string');
    if (!fieldName) return body;
    return seq([
      mark({ type: 'field-open', field: fieldName }),
      body,
      mark({ type: 'field-close', field: fieldName }),
    ], `string:${fieldName}`);
  }

  const digit = b(U.mask([0x30, 0x39]), 'digit');
  const oneNine = b(U.mask([0x31, 0x39]), '1-9');

  function jInteger(fieldName = null) {
    const body = seq([
      rep(b(U.byteMask(0x2d), 'minus'), 0, 'sign'),
      alt([b(U.byteMask(0x30)), seq([oneNine, rep(digit, 0)])]),
    ], 'integer');
    if (!fieldName) return body;
    return seq([
      mark({ type: 'field-open', field: fieldName }),
      body,
      mark({ type: 'field-close', field: fieldName }),
    ], `integer:${fieldName}`);
  }

  const spacing = opts.spacing ?? false;
  const gap = () => spacing
    ? rep(b(U.byteMask(0x20, 0x09, 0x0a, 0x0d)), 0, 'ws')
    : emptyNode();

  function compileType(type, fieldName) {
    switch (type.kind) {
      case 'string':
        return jString(fieldName);
      case 'integer':
        return jInteger(fieldName);
      case 'literal':
        return seq([
          mark({ type: 'field-open', field: fieldName }),
          alt(type.values.map(v => literalBytes(JSON.stringify(v))), 'literal-choice'),
          mark({ type: 'field-close', field: fieldName }),
        ], `literal:${fieldName}`);
      case 'when': {
        const thenNode = type.thenType.kind === 'empty' ? null : compileType(type.thenType, fieldName);
        const elseNode = type.elseType.kind === 'empty' ? null : compileType(type.elseType, fieldName);
        const choices = { match: thenNode, other: elseNode };
        return dyn((ctx) => {
          const actual = readPath(ctx, type.cond.path);
          if (actual === type.cond.equals) {
            return thenNode ? { choice: 'match' } : { fail: { path: type.cond.path, expected: type.cond.equals, actual } };
          }
          return elseNode ? { choice: 'other' } : { fail: { path: type.cond.path, expected: type.cond.equals, actual } };
        }, `when:${fieldName ?? type.cond.path.join('.')}`, [type.cond.path[0]], choices);
      }
      case 'empty':
        return null;
      default:
        throw new DslError('未知类型 ' + type.kind);
    }
  }

  function commaBefore(idx) {
    const choices = {
      yes: seq([literalBytes(','), gap()], 'comma'),
      no: emptyNode(),
    };
    return dyn((ctx) => {
      const presentSoFar = schema.fields
        .slice(0, idx)
        .some(f => !f.optional || Object.prototype.hasOwnProperty.call(ctx.fields, f.name));
      return { choice: presentSoFar ? 'yes' : 'no' };
    }, `comma:${schema.fields[idx].name}`, schema.fields.slice(0, idx).map(f => f.name), choices);
  }

  const items = [literalBytes('{'), gap()];
  schema.fields.forEach((field, idx) => {
    const key = seq([literalBytes(JSON.stringify(field.name)), literalBytes(':'), gap()], `key:${field.name}`);
    const present = seq([key, compileType(field.type, field.name)], `present:${field.name}`);
    if (field.optional) {
      const withComma = idx > 0 ? seq([commaBefore(idx), present], `present-c:${field.name}`) : present;
      items.push(alt([withComma, emptyNode()], `optional:${field.name}`));
    } else if (idx > 0) {
      items.push(seq([commaBefore(idx), present], `required-c:${field.name}`));
    } else {
      items.push(present);
    }
  });
  for (const r of schema.requires) {
    items.push(check((ctx) => {
      const actual = readPath(ctx, r.path);
      if (actual !== r.equals) {
        return { ok: false, reason: { path: r.path, expected: r.equals, actual } };
      }
      return { ok: true };
    }, `require:${r.path.join('.')}`));
  }
  items.push(gap(), literalBytes('}'));
  return seq(items, `record:${schema.name}`);
}

export function compileSchema(schema, opts = {}) {
  validatePaths(schema);
  const root = buildGrammar(schema, opts);
  // 稳定哈希只依赖 schema 纯数据内容，跨进程/跨编译一致，供断点核对文法。
  const canonical = JSON.stringify(schema, Object.keys(schema).sort());
  const hash = `grammar-${schema.name}-${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
  return { schema, root, hash };
}

// ---- 模块级薄封装构造器（供独立单元测试；非编译主路径） ----

export function b(mask, label = 'byte') {
  return moduleNode('b', { mask, label });
}
export function seq(items, label = 'seq') {
  return moduleNode('seq', { items: items.filter(n => n !== null), label });
}
export function alt(branches, label = 'alt') {
  const flat = branches.filter(n => n !== null);
  return flat.length === 1 ? flat[0] : moduleNode('alt', { branches: flat, label });
}
export function rep(item, min = 0, label = 'rep') {
  return moduleNode('rep', { min, item, label });
}
export function dyn(resolve, label = 'dyn', dependsOn = [], choices = null) {
  return moduleNode('dyn', { resolve, label, dependsOn, choices });
}
export function check(predicate, label = 'check') {
  return moduleNode('check', { predicate, label });
}
export function mark(event, label = 'mark') {
  return moduleNode('mark', { event, label });
}
export function emptyNode() {
  return seq([], 'empty');
}
export function literalBytes(text) {
  const bytes = Buffer.from(text, 'utf8');
  return seq([...bytes].map(x => b(U.byteMask(x), `lit:${text}`)), `literal:${text}`);
}
