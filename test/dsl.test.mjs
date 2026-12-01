import test from 'node:test';
import assert from 'node:assert/strict';
import * as U from '../src/utf8.mjs';
import { parseProgram } from '../src/dsl.mjs';
import { compileSchema } from '../src/grammar.mjs';
import { DslError } from '../src/errors.mjs';

test('UTF-8 字节集合拒绝超短编码与代理区首字节组合', () => {
  // C0/C1 永远不是合法首字节。
  assert.equal(U.contains(U.lead2, 0xc0), false);
  assert.equal(U.contains(U.lead2, 0xc1), false);
  assert.equal(U.contains(U.lead2, 0xc2), true);
  assert.equal(U.contains(U.lead2, 0xdf), true);
  // E0 的第二字节必须 A0-BF；ED 的第二字节必须 80-9F。
  assert.equal(U.contains(U.e0Second, 0x9f), false);
  assert.equal(U.contains(U.e0Second, 0xa0), true);
  assert.equal(U.contains(U.edSecond, 0x9f), true);
  assert.equal(U.contains(U.edSecond, 0xa0), false);
  // F4 之后越界、F5-FF 非法。
  assert.equal(U.contains(U.f4Second, 0x8f), true);
  assert.equal(U.contains(U.f4Second, 0x90), false);
  assert.equal(U.contains(U.lead4, 0xf5), false);
});

test('nextPending 正确跟踪半个多字节字符', () => {
  // 花 = E8 8A B1
  assert.equal(U.nextPending(0, 0xe8), 2);
  assert.equal(U.nextPending(2, 0x8a), 1);
  assert.equal(U.nextPending(1, 0xb1), 0);
  // ASCII 立即归零
  assert.equal(U.nextPending(0, 0x41), 0);
});

test('DSL 前端解析字段、可选项、when 依赖与字面量', () => {
  const schema = parseProgram(`
    record Result {
      mode: literal("text" | "number");
      data: when mode == "text" then string else integer;
      note?: string;
    } stop only after complete;
  `);
  assert.equal(schema.name, 'Result');
  assert.equal(schema.fields.length, 3);
  assert.deepEqual(schema.fields.map(f => f.optional), [false, false, true]);
  assert.equal(schema.fields[0].type.kind, 'literal');
  assert.deepEqual(schema.fields[0].type.values, ['text', 'number']);
  const when = schema.fields[1].type;
  assert.equal(when.kind, 'when');
  assert.deepEqual(when.cond.path, ['mode']);
  assert.equal(when.cond.equals, 'text');
  assert.equal(when.thenType.kind, 'string');
  assert.equal(when.elseType.kind, 'integer');
});

test('DSL 前端支持字面转义与 require 条件', () => {
  const schema = parseProgram(`
    record R {
      tag: literal("a\\"b\\\\c");
      require tag == "a\\"b\\\\c";
    } stop only after complete;
  `);
  assert.equal(schema.fields[0].type.values[0], 'a"b\\c');
  assert.deepEqual(schema.requires[0].path, ['tag']);
});

test('DSL 前端拒绝未闭合字符串与未知类型', () => {
  assert.throws(() => parseProgram('record R { a: "unterminated; } stop only after complete;'), DslError);
  assert.throws(() => parseProgram('record R { a: wtf; } stop only after complete;'), /期望类型/);
  assert.throws(
    () => compileSchema(parseProgram('record R { a: string; b: when ghost == "x" then string; } stop only after complete;')),
    /不存在的字段/,
  );
});
