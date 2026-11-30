import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("中文字符横跨两词片，STOP 同时可被候选端提供。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.tokenBytes.b,"e8");
  assert.ok(records.events[4].ids.includes("STOP"));
});
