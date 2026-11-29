import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("同样的标志读值不能证明读到了新帧。", async () => {
  const { records } = await readInput();
  assert.equal(records.results[0].flag,records.results[1].flag);
  assert.notEqual(records.results[0].data,records.results[1].data);
  assert.deepEqual(records.results[1].readsFrom,{});
});
