import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, cp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readInput } from './input.mjs';
import { parseProgram } from './dsl.mjs';
import { compileTarget } from './compile.mjs';
import { verifyRun, planNext, installedForRun } from './verify.mjs';
import { buildAcceptance, queryAcceptance, recordAcceptance } from './acceptance.mjs';

async function loadFixture() {
  const { source, records } = await readInput();
  return { program: parseProgram(source.toString('utf8')), records };
}

// 在临时目录搭一组同格式的交换声明（另一组声明也能走同一验证流程）。
async function makeExchange(programText, records) {
  const dir = await mkdtemp(join(tmpdir(), 'workshop-exchange-'));
  const program = Buffer.from(programText, 'utf8');
  const rec = Buffer.from(JSON.stringify(records, null, 2), 'utf8');
  const manifest = {
    'program.txt': createHash('sha256').update(program).digest('hex'),
    'records.json': createHash('sha256').update(rec).digest('hex'),
  };
  await writeFile(join(dir, 'program.txt'), program);
  await writeFile(join(dir, 'records.json'), rec);
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const load = async () => {
    const { source, records: r } = await readInput(dir);
    return { program: parseProgram(source.toString('utf8')), records: r };
  };
  return { dir, cleanup, load };
}

test('解析：共享单元、线程、发布关系与声明标注', async () => {
  const { program } = await loadFixture();
  assert.deepEqual(program.cells, [
    { name: 'frame', atomic: false, initial: 0 },
    { name: 'ready', atomic: true, initial: 0 },
  ]);
  assert.equal(program.threads.length, 2);
  assert.equal(program.requires.length, 1);
  assert.equal(program.requires[0].text, 'flag==1 implies data==9');
  assert.deepEqual(program.writes.map(w => [w.id, w.cell, w.value, w.mode]), [
    ['w1', 'frame', 9, null],
    ['w2', 'ready', 1, 'release'],
  ]);
  assert.deepEqual(program.reads.map(r => [r.reg, r.cell, r.mode]), [
    ['flag', 'ready', 'acquire'],
    ['data', 'frame', null],
  ]);
  assert.deepEqual(program.declaredItems.sort(), ['acquire@flag', 'release@w2']);
});

test('编译 strict：普通指令已足够，声明标注冗余', async () => {
  const { program, records } = await loadFixture();
  const r = compileTarget(program, records, 'strict');
  assert.equal(r.plainSufficient, true);
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.recommendation.items, []);
  assert.deepEqual(r.redundantDeclared.sort(), ['acquire@flag', 'release@w2']);
  const keys = r.allowedOutcomes.map(o => JSON.stringify(o.regs)).sort();
  assert.deepEqual(keys, ['{"data":9,"flag":1}', '{"flag":0}']);
});

test('编译 relaxed：指认违约读写关系，给出零连带的最小约束', async () => {
  const { program, records } = await loadFixture();
  const r = compileTarget(program, records, 'relaxed');
  assert.equal(r.plainSufficient, false);
  // 旧帧与新标志同时被看到：flag 取自 w2，data 仍取自 init:frame。
  assert.deepEqual(r.violationWitness.outcome, { data: 0, flag: 1 });
  assert.deepEqual(r.violationWitness.readsFrom, { flag: 'w2', data: 'init:frame' });
  assert.deepEqual(r.violationWitness.reorders, [
    { thread: 'producer', earlier: 'w1', later: 'w2', class: 'store-store' },
  ]);
  // 最小约束：规程已声明的 release@w2，成本 2 不超预算 4，对其他组合零影响。
  assert.deepEqual(r.recommendation.items, ['release@w2']);
  assert.equal(r.recommendation.cost, 2);
  assert.equal(r.recommendation.collateral, 0);
  assert.ok(r.candidatesChecked >= 6);
  assert.deepEqual(r.redundantDeclared, ['acquire@flag']);
  assert.deepEqual(r.undeliverable, []);
});

test('验证 r1：普通指令下已看到违反，出处唯一且可解释', async () => {
  const { program, records } = await loadFixture();
  const v = verifyRun(program, records, 'r1');
  assert.equal(v.verdict, 'violation');
  assert.equal(v.explained, true);
  assert.deepEqual(v.installed, []);
  assert.deepEqual(v.violatedRequires, [0]);
  assert.deepEqual(v.compatibleOrigins, [{ flag: 'w2', data: 'init:frame' }]);
  assert.deepEqual(v.possibleSources.data, ['init:frame']);
});

test('验证 r2/r3：满足发布关系，r3 出处与 strictWitnesses 一致', async () => {
  const { program, records } = await loadFixture();
  const v2 = verifyRun(program, records, 'r2');
  assert.equal(v2.verdict, 'satisfied');
  assert.deepEqual(v2.compatibleOrigins, [{ flag: 'w2', data: 'w1' }]);
  const v3 = verifyRun(program, records, 'r3');
  assert.equal(v3.verdict, 'satisfied');
  for (const w of records.strictWitnesses) {
    assert.deepEqual(v3.possibleSources[w.read], w.possibleSources);
  }
});

test('验证：证据与所报目标语义矛盾时判 inconsistent', async () => {
  const { program, records } = await loadFixture();
  const cooked = {
    ...records,
    results: [{ run: 'rx', target: 'strict', flag: 1, data: 0, readsFrom: {} }],
  };
  const v = verifyRun(program, cooked, 'rx');
  assert.equal(v.verdict, 'inconsistent');
  assert.equal(v.explained, false);
  const plan = planNext(program, cooked, 'rx');
  assert.ok(plan.nextRound.observe.some(a => a.action === 'recheck-target-semantics'));
});

test('另一组交换声明：只留最终读值时数出两种相容出处并给出区分规程', async () => {
  const text = [
    'cell x initial 0',
    'atomic go initial 0',
    'thread p { write x=1; write x=1; write go=1 release }',
    'thread c { s = read go acquire; if s==1 { a = read x } }',
    'require s==1 implies a==1',
    '',
  ].join('\n');
  const records = {
    targets: { relaxed: { reorder: ['store-store'], fences: ['release', 'acquire', 'full'], cost: 1 } },
    results: [{ run: 'q1', target: 'relaxed', s: 1, a: 1, readsFrom: {} }],
    events: [
      { id: 'w1', write: 'x', value: 1 },
      { id: 'w2', write: 'x', value: 1 },
      { id: 'w3', write: 'go', value: 1 },
    ],
    budgets: { relaxed: 4 },
    runs: [{ id: 'q1', target: 'relaxed', installed: ['ordinary'] }],
  };
  const { cleanup, load } = await makeExchange(text, records);
  try {
    const { program, records: rec } = await load();
    const v = verifyRun(program, rec, 'q1');
    assert.equal(v.verdict, 'satisfied');
    assert.equal(v.compatibleOrigins.length, 2);
    assert.deepEqual(v.ambiguousReads, ['a']);
    assert.deepEqual(v.possibleSources.a, ['w1', 'w2']);
    const plan = planNext(program, rec, 'q1');
    const rec_src = plan.nextRound.observe.find(a => a.action === 'record-read-source');
    assert.deepEqual(rec_src.reads, ['a']);
    // 同一规程在 relaxed 上的编译结论：release@w3 即可，零连带。
    const c = compileTarget(program, rec, 'relaxed');
    assert.deepEqual(c.recommendation.items, ['release@w3']);
    assert.equal(c.recommendation.collateral, 0);
  } finally {
    await cleanup();
  }
});

test('编译：目标缺原语或超预算时明确哪组承诺无法下发', async () => {
  const text = [
    'cell x initial 0',
    'atomic go initial 0',
    'thread p { write x=1; write go=1 release }',
    'thread c { s = read go acquire; if s==1 { a = read x } }',
    'require s==1 implies a==1',
    '',
  ].join('\n');
  const base = {
    results: [],
    events: [
      { id: 'w1', write: 'x', value: 1 },
      { id: 'w2', write: 'go', value: 1 },
    ],
  };
  const missing = {
    ...base,
    targets: { weak: { reorder: ['store-store'], fences: [], cost: 1 } },
    budgets: { weak: 0 },
  };
  const pricey = {
    ...base,
    targets: { pricey: { reorder: ['store-store'], fences: ['release'], cost: 5 } },
    budgets: { pricey: 4 },
  };
  const ex1 = await makeExchange(text, missing);
  const ex2 = await makeExchange(text, pricey);
  try {
    const l1 = await ex1.load();
    const c1 = compileTarget(l1.program, l1.records, 'weak');
    assert.equal(c1.recommendation, null);
    assert.equal(c1.undeliverable.length, 1);
    assert.equal(c1.undeliverable[0].reason, 'missing-primitive');
    assert.equal(c1.undeliverable[0].require, 's==1 implies a==1');
    const l2 = await ex2.load();
    const c2 = compileTarget(l2.program, l2.records, 'pricey');
    assert.equal(c2.recommendation, null);
    assert.equal(c2.undeliverable[0].reason, 'over-budget');
  } finally {
    await ex1.cleanup();
    await ex2.cleanup();
  }
});

test('下一轮观察规程：违约轮次给出安装约束与记录屏障', async () => {
  const { program, records } = await loadFixture();
  const plan = planNext(program, records, 'r1');
  assert.deepEqual(plan.nextRound.install, ['release@w2']);
  assert.ok(plan.nextRound.observe.some(a => a.action === 'record-fence'));
});

test('installed 解析：ordinary 为空、release/acquire 展开声明标注', async () => {
  const { program, records } = await loadFixture();
  assert.deepEqual(installedForRun(program, records, 'r1'), []);
  assert.deepEqual(installedForRun(program, records, 'r2'), ['acquire@flag', 'release@w2']);
  assert.deepEqual(installedForRun(program, records, 'r3'), ['acquire@flag', 'release@w2']);
});

test('验收记录：可查询当时语义与屏障，且不可被后轮替换', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workshop-accept-'));
  try {
    await cp('fixtures', dir, { recursive: true });
    const { source, records } = await readInput(dir);
    const program = parseProgram(source.toString('utf8'));
    const clock = () => '2026-11-29T00:00:00.000Z';
    const entry = buildAcceptance(program, records, 'r1', clock);
    assert.equal(entry.target, 'relaxed');
    assert.deepEqual(entry.installed, []);
    assert.equal(entry.verdict.outcome, 'violation');
    assert.match(entry.semanticsHash, /^[0-9a-f]{64}$/);
    assert.match(entry.evidenceHash, /^[0-9a-f]{64}$/);

    const first = await recordAcceptance(dir, entry);
    assert.equal(first.recorded, true);
    const got = await queryAcceptance(dir, 'r1');
    assert.deepEqual(got.semantics, entry.semantics);
    assert.deepEqual(got.installed, entry.installed);

    // 相同内容重复提交是幂等的；内容不同则拒绝替换。
    const again = await recordAcceptance(dir, { ...entry, decidedAt: '2026-11-30T00:00:00.000Z' });
    assert.equal(again.recorded, false);
    const tampered = { ...entry, verdict: { ...entry.verdict, outcome: 'satisfied' } };
    await assert.rejects(recordAcceptance(dir, tampered), /不可替换/);
    const after = await queryAcceptance(dir, 'r1');
    assert.equal(after.verdict.outcome, 'violation');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('事件清单与规程写入不符时给出警告', async () => {
  const { program, records } = await loadFixture();
  const cooked = {
    ...records,
    events: [{ id: 'w1', write: 'frame', value: 8 }],
  };
  const v = verifyRun(program, cooked, 'r1');
  assert.equal(v.warnings.length, 1);
  assert.match(v.warnings[0], /w1/);
});
