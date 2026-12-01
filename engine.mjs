// 端到端演示：读取表单声明与词片资料，逐 offers/selected 事件做本地增量约束，
// 最后补 STOP 收尾并打印文档、共享字段与每类拒绝统计。
//
// 运行：node engine.mjs [资料目录，默认 fixtures]

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseProgram } from './src/dsl.mjs';
import { compileSchema } from './src/grammar.mjs';
import { LocalExecutor } from './src/executor.mjs';
import { EventSession, eventsFromRecords } from './src/session.mjs';
import { ReplayRunner } from './src/replay.mjs';

export async function runEngine(folder = 'fixtures') {
  const source = await readFile(join(folder, 'program.txt'), 'utf8');
  const records = JSON.parse(await readFile(join(folder, 'records.json'), 'utf8'));

  const grammar = compileSchema(parseProgram(source));
  const { vocab, events } = eventsFromRecords(records);

  const executor = new LocalExecutor(grammar, { vocab, maxTokens: records.budget });
  const session = new EventSession(executor, { vocab, events });
  const trace = await session.run();

  // 资料末尾只给 offers；文档既已闭合，STOP 现在是唯一可结束选择。
  let stopOutcome = 'not-offered';
  if (executor.parser.accepted) {
    executor.offer(['STOP']);
    executor.stop('STOP');
    stopOutcome = 'stopped';
  }

  const replay = new ReplayRunner(grammar, { vocab, maxTokens: records.budget }).run(events, 'first');
  const rejectionCounts = Object.fromEntries(
    Object.entries(replay.rejections).map(([cat, arr]) => [cat, arr.length]),
  );

  return {
    grammarHash: grammar.hash,
    stopOutcome,
    result: executor.result(),
    rejectionCounts,
    offerSteps: trace.filter(t => t.kind === 'offers').length,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const summary = await runEngine(process.argv[2]);
  console.log(JSON.stringify(summary, null, 2));
}
