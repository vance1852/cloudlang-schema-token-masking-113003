import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProgram } from '../src/dsl.mjs';
import { compileSchema } from '../src/grammar.mjs';
import { LocalExecutor, normalizeVocab } from '../src/executor.mjs';
import { EventSession, eventsFromRecords, decodeWireSessions, eventsFromEnvelopes } from '../src/session.mjs';
import { ReplayRunner } from '../src/replay.mjs';
import { CATEGORY } from '../src/errors.mjs';

const RESULT_PROGRAM = `
  record Result {
    mode: literal("text" | "number");
    data: when mode == "text" then string else integer;
    note?: string;
  } stop only after complete;
`;

function grammar() {
  return compileSchema(parseProgram(RESULT_PROGRAM));
}

const VOCAB = {
  a: '7b226d6f6465223a2274657874222c2264617461223a22', // {"mode":"text","data":"
  b: 'e8',
  c: '8ab1227d', // 花的剩余 + "}
  d: '31327d',   // 12}
  e: '227d',
  f: '5c22',     // \"
};

test('端到端：跨词片多字节字符逐片约束、最终 STOP 产出完整文档', async () => {
  const ex = new LocalExecutor(grammar(), { vocab: VOCAB, maxTokens: 4 });
  const commits = [];
  ex.on('commit', fresh => commits.push(fresh.map(c => c.field)));

  assert.deepEqual(ex.offer(['a', 'd', 'STOP']).allowed, ['a']);
  ex.select('a');
  // 半字符片 b：单独允许，且 STOP 在半字符状态被终止错误拒绝
  const m2 = ex.offer(['b', 'd', 'e', 'STOP']);
  assert.ok(m2.allowed.includes('b'));
  const stopAtHalf = m2.rejected.find(r => r.id === 'STOP');
  assert.equal(stopAtHalf.category, CATEGORY.TERMINATION);
  ex.select('b');
  assert.equal(ex.parser.hasPendingChar, true);
  // 半字符位置不允许断点
  assert.throws(() => ex.checkpoint(), /半个 UTF-8/);

  ex.select('c'); // 花 + "}
  assert.equal(ex.parser.accepted, true);
  // mode/data 作为共享事实已提交
  assert.deepEqual(Object.keys(ex.result().committed).sort(), ['data', 'mode']);
  assert.ok(commits.some(fields => fields.includes('mode')));

  const finalMask = ex.offer(['STOP', 'f']);
  assert.equal(finalMask.canStop, true);
  assert.equal(finalMask.mustStop, true); // 唯一可结束选择
  const result = ex.stop();
  assert.deepEqual(result.document, { mode: 'text', data: '花' });
});

test('断点只在字节对齐位置取得，且恢复后产出一致', () => {
  const ex = new LocalExecutor(grammar(), { vocab: VOCAB });
  ex.select('a');
  const cp = ex.checkpoint(); // 字节对齐
  assert.equal(cp.byteLength > 0, true);
  assert.equal(cp.grammarHash, ex.grammar.hash);

  const restored = new LocalExecutor(grammar(), { vocab: VOCAB });
  restored.restore(cp);
  assert.equal(restored.parser.outputBytes().toString('hex'), ex.parser.outputBytes().toString('hex'));
  restored.select('b');
  restored.select('c');
  const result = restored.stop();
  assert.deepEqual(result.document, { mode: 'text', data: '花' });
});

test('换文法恢复被拒绝，除非显式允许', () => {
  const ex = new LocalExecutor(grammar(), { vocab: VOCAB });
  ex.select('a');
  const cp = ex.checkpoint();
  const other = compileSchema(parseProgram('record Other { x: integer; } stop only after complete;'));
  const ex2 = new LocalExecutor(other, { vocab: {} });
  assert.throws(() => ex2.restore(cp), /另一份表单文法/);
  // 文法不匹配的节点引用也会被识别
  assert.throws(() => ex2.restore(cp, { allowGrammar: true }));
});

test('中途更换词片集合：新集合按当前状态重新约束', () => {
  const ex = new LocalExecutor(grammar(), { vocab: VOCAB });
  ex.select('a');
  // 换成只含当前所有状态都无法消费字节的新表（0x00 控制字符非法）
  ex.replaceVocab({ z: '00' });
  const mask = ex.offer(['z', 'STOP']);
  assert.equal(mask.allowed.length, 0);
  assert.equal(mask.rejected[0].category, CATEGORY.CHARACTER);
});

test('选择被约束拒绝的词片会抛出对应类别错误', () => {
  const ex = new LocalExecutor(grammar(), { vocab: VOCAB });
  // d=12} 在起始 { 位置是字符错误
  assert.throws(() => ex.select('d'), err => err.category === CATEGORY.CHARACTER);
});

test('预算耗尽触发 budget 终止错误', () => {
  const ex = new LocalExecutor(grammar(), { vocab: VOCAB, maxTokens: 1 });
  ex.select('a');
  // 下一个词片超出预算
  const mask = ex.offer(['b']);
  assert.equal(mask.rejected[0]?.category, CATEGORY.BUDGET);
});

test('接收者区分共享事实与仍有分歧的待决字段', () => {
  const ex = new LocalExecutor(grammar(), { vocab: VOCAB });
  ex.select('a'); // mode 已闭合
  const shared = ex.parser.committedFields();
  assert.equal(shared.mode, 'text');
  // data 尚未出现
  assert.equal('data' in shared, false);
});

test('事件流：从 records 资料摄取并驱动，产出文档', async () => {
  const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
  const { vocab, events } = eventsFromRecords(records);
  const ex = new LocalExecutor(grammar(), { vocab, maxTokens: records.budget });
  const trace = await new EventSession(ex, { vocab, events }).run();
  // 资料最后只有 offers 没有 stop，补一个 STOP 收尾
  ex.offer(['STOP']);
  const result = ex.stop();
  assert.deepEqual(result.document, { mode: 'text', data: '花' });
  // 轨迹中至少有一次 offers 掩码
  assert.ok(trace.some(t => t.kind === 'offers'));
});

test('事件流：NDJSON 分片重组后与 records 事件等价', async () => {
  const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
  const envelopes = decodeWireSessions(sessions).flat();
  const events = eventsFromEnvelopes(envelopes);
  assert.ok(events.length >= 6);
  assert.equal(events[0].kind, 'offers');
  assert.equal(events[1].kind, 'selected');
  // 分片边界无消息含义：重组出的事件 id 与 records 一致
  assert.deepEqual(events[0].ids, ['a', 'd', 'STOP']);
});

test('复跑：换选择策略并逐条查询四类拒绝', async () => {
  const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
  const { vocab, events } = eventsFromRecords(records);
  const runner = new ReplayRunner(grammar(), { vocab, maxTokens: records.budget });
  const report = runner.run(events, 'first');
  assert.equal(report.fatal, null);
  // 每类拒绝键都存在
  for (const cat of Object.values(CATEGORY)) {
    assert.ok(cat in report.rejections, `缺少类别 ${cat}`);
  }
  // 资料里 STOP 在未闭合/半字符时被提供 → 存在 termination 拒绝
  assert.ok(report.rejections.termination.length > 0);
});

test('复跑：换词表后字符拒绝可被复现', async () => {
  const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
  const { events } = eventsFromRecords(records);
  const badVocab = { ...VOCAB, a: '5b' }; // [ 而非 {
  const runner = new ReplayRunner(grammar(), { vocab: badVocab, maxTokens: 10 });
  const report = runner.run(events, 'first');
  assert.ok(report.rejections.character.length > 0);
});

test('复跑：换文法后跨字段/终止分歧被记录', () => {
  const numberOnly = compileSchema(parseProgram(`
    record Result {
      mode: literal("number");
      data: integer;
    } stop only after complete;
  `));
  const events = [
    { kind: 'offers', ids: ['a'] },
    { kind: 'selected', id: 'a' },
  ];
  const runner = new ReplayRunner(numberOnly, { vocab: { a: VOCAB.a } });
  const report = runner.run(events, 'first');
  // 原文法期望 mode:"text"，新文法只接受 "number" → 字符或跨字段失败
  const totalRejected = Object.values(report.rejections).reduce((n, arr) => n + arr.length, 0);
  assert.ok(totalRejected > 0 || report.fatal !== null);
});

test('normalizeVocab 处理对象表、数组表与控制片', () => {
  const entries = normalizeVocab({ x: 'ff', STOP: '' });
  assert.equal(entries.find(e => e.id === 'x').bytes.toString('hex'), 'ff');
  assert.equal(entries.find(e => e.id === 'STOP').control, true);
  const arr = normalizeVocab([{ id: 'y', bytes: Buffer.from('01', 'hex') }, { id: 'STOP', control: true }]);
  assert.equal(arr.find(e => e.id === 'y').bytes.length, 1);
  assert.equal(arr.find(e => e.id === 'STOP').control, true);
});
