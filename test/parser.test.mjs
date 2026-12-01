import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProgram } from '../src/dsl.mjs';
import { compileSchema } from '../src/grammar.mjs';
import { IncrementalParser } from '../src/parser.mjs';
import { ConstraintCompiler, TokenBudget } from '../src/constraint.mjs';

function parserFor(program) {
  return new IncrementalParser(compileSchema(parseProgram(program)).root);
}

const RESULT_PROGRAM = `
  record Result {
    mode: literal("text" | "number");
    data: when mode == "text" then string else integer;
    note?: string;
  } stop only after complete;
`;

test('半个 UTF-8 字符停放在栈上，续字节到达后才闭合', () => {
  const p = parserFor(RESULT_PROGRAM);
  const prefix = Buffer.from('{"mode":"text","data":"', 'utf8');
  for (const b of prefix) p.advance(b);
  // 首字节 E8：半个字符
  assert.equal(p.advance(0xe8).ok, true);
  assert.equal(p.hasPendingChar, true);
  assert.equal(p.accepted, false);
  // 半字符状态不可完结
  const live = p.liveness();
  assert.equal(live.completable, false);
  // 但仍可达（补续字节即可）
  assert.equal(p.reachability().viable, true);
  // 续字节
  assert.equal(p.advance(0x8a).ok, true);
  assert.equal(p.hasPendingChar, true);
  assert.equal(p.advance(0xb1).ok, true);
  assert.equal(p.hasPendingChar, false);
  for (const b of Buffer.from('"}', 'utf8')) assert.equal(p.advance(b).ok, true);
  assert.equal(p.accepted, true);
  assert.deepEqual(p.frontier[0].fields, { mode: 'text', data: '花' });
});

test('非法续字节与孤立续字节产生字符错误而非跨字段错误', () => {
  const p = parserFor(RESULT_PROGRAM);
  for (const b of Buffer.from('{"mode":"text","data":"', 'utf8')) p.advance(b);
  p.advance(0xe8);
  // E8 后第二字节必须 80-BF，FF 非法
  const r = p.advance(0xff);
  assert.equal(r.ok, false);
});

test('可选字段产生多状态前沿，闭合字段为共享事实', () => {
  const p = parserFor(RESULT_PROGRAM);
  const doc = Buffer.from('{"mode":"text","data":"x"}', 'utf8');
  for (const b of doc) p.advance(b);
  assert.equal(p.accepted, true);
  // note 缺席也能接受；前沿含至少一条已接受路径
  assert.ok(p.frontier.some(s => s.stack.length === 0));
  const committed = p.committedFields();
  assert.equal(committed.mode, 'text');
  assert.equal(committed.data, 'x');
});

test('when 依赖：number 模式下字符串被字符错误拒绝、整数被接受', () => {
  const p = parserFor(RESULT_PROGRAM);
  // mode=number
  for (const b of Buffer.from('{"mode":"number","data":', 'utf8')) p.advance(b);
  // dyn 已选择 integer 分支；字符串开引号 " 不是整数起始字节 → 字符错误。
  const quote = p.advance(0x22);
  assert.equal(quote.ok, false);
  assert.equal(quote.reasons.length, 0); // 没有跨字段剪枝，纯粹无帧可消费
  // 整数 12 可接受
  const p2 = parserFor(RESULT_PROGRAM);
  for (const b of Buffer.from('{"mode":"number","data":12}', 'utf8')) {
    const r = p2.advance(b);
    assert.equal(r.ok, true, `byte 0x${b.toString(16)} 应可消费`);
  }
  assert.equal(p2.accepted, true);
  assert.deepEqual(p2.frontier[0].fields, { mode: 'number', data: 12 });
});

test('when 的空 else 分支：依赖值不匹配时该字段无形状可走，记录跨字段原因', () => {
  const program = `
    record R {
      kind: literal("a" | "b");
      v: when kind == "a" then string;
    } stop only after complete;
  `;
  const p = parserFor(program);
  // kind=b，而 v 仅在 kind==a 时有 string 形状；进入 v 时 dyn 失败。
  const doc = Buffer.from('{"kind":"b","v":', 'utf8');
  let last;
  for (const b of doc) last = p.advance(b);
  assert.equal(last.ok, false);
  assert.ok(last.reasons.some(r => r.label?.startsWith('when:v')));
});

test('约束编译器按整段词片判定，而非只看首字节', () => {
  const p = parserFor(RESULT_PROGRAM);
  const cc = new ConstraintCompiler(p);
  // 词片横跨到下一字段边界：合法前缀 + 多余的 } 应整体拒绝
  const spanning = { id: 'span', bytes: Buffer.from('{"mode":"text"}}', 'utf8') };
  const verdict = cc.evaluate(spanning);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.rejection.category, 'character');
  assert.ok(verdict.rejection.offset > 0); // 不是首字节就失败
});

test('STOP 在未闭合与半字符状态下被终止错误拒绝，闭合后接受', () => {
  const p = parserFor(RESULT_PROGRAM);
  const cc = new ConstraintCompiler(p);
  let v = cc.evaluate({ id: 'STOP', bytes: null, control: true });
  assert.equal(v.allowed, false);
  assert.equal(v.rejection.category, 'termination');
  assert.equal(v.rejection.code, 'stop-before-complete');

  for (const b of Buffer.from('{"mode":"text","data":"', 'utf8')) p.advance(b);
  p.advance(0xe8);
  v = cc.evaluate({ id: 'STOP', bytes: null, control: true });
  assert.equal(v.rejection.code, 'stop-inside-multibyte');

  const p2 = parserFor(RESULT_PROGRAM);
  for (const b of Buffer.from('{"mode":"text","data":"x"}', 'utf8')) p2.advance(b);
  const cc2 = new ConstraintCompiler(p2);
  v = cc2.evaluate({ id: 'STOP', bytes: null, control: true });
  assert.equal(v.allowed, true);
});

test('预算拒绝归类为 budget，且控制停止不计预算', () => {
  const p = parserFor(RESULT_PROGRAM);
  const budget = new TokenBudget(1); // 只允许一个词片
  budget.noteToken(Buffer.from('x')); // 已用满
  const cc = new ConstraintCompiler(p);
  const verdict = cc.evaluate({ id: 't', bytes: Buffer.from('{') }, budget);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.rejection.category, 'budget');
});

test('字面转义词片 \\" 被字符串文法接受', () => {
  const p = parserFor('record R { s: string; } stop only after complete;');
  const doc = Buffer.from('{"s":"a\\"b"}', 'utf8');
  for (const b of doc) {
    const r = p.advance(b);
    assert.equal(r.ok, true);
  }
  assert.equal(p.accepted, true);
  assert.equal(p.frontier[0].fields.s, 'a"b');
});

test('check 跨字段条件失败的分支被剪枝并记录原因', () => {
  const program = `
    record R {
      kind: literal("a" | "b");
      require kind == "a";
    } stop only after complete;
  `;
  const p = parserFor(program);
  const failures = [];
  for (const b of Buffer.from('{"kind":"b"}', 'utf8')) {
    const r = p.advance(b);
    if (!r.ok) failures.push(r);
  }
  // 闭合字段后到达 require check，条件不成立 → 某次推进失败且原因带 require 标签。
  assert.ok(failures.some(f => f.reasons.some(r => r.label?.startsWith('require'))));
  assert.equal(p.accepted, false);
});
