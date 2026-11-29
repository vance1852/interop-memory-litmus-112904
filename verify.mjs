// verify.mjs — 本地轨迹验证：装置可只交回部分 readsFrom 甚至只留最终读值。
// 验证器按“当时实际安装的约束”（runs 记录）重放目标语义，
// 数清仍与证据相容的读值出处有几种、是否已看到违反，
// 并为新一轮生成能区分这些出处的观察规程。

import { enumerate, violatedRequires } from './model.mjs';
import { compileTarget } from './compile.mjs';
import { stableStringify } from './util.mjs';

const RESERVED = new Set(['run', 'target', 'readsFrom']);

// 一轮运行实际安装的约束：runs 记录为准；缺省按规程声明的全部标注。
export function installedForRun(program, records, runId) {
  const entry = (records.runs ?? []).find(r => r.id === runId);
  const tokens = entry?.installed ?? program.declaredItems;
  const items = [];
  for (const t of tokens) {
    if (t === 'ordinary') continue;
    if (t === 'release' || t === 'acquire') {
      items.push(...program.declaredItems.filter(d => d.startsWith(t + '@')));
    } else {
      items.push(t);
    }
  }
  return [...new Set(items)].sort();
}

export function verifyRun(program, records, runId) {
  const result = (records.results ?? []).find(r => r.run === runId);
  if (!result) throw new Error(`找不到运行记录 ${runId}`);
  const targetName = result.target;
  const target = records.targets?.[targetName];
  if (!target) throw new Error(`运行 ${runId} 声称的目标 ${targetName} 不在资料中`);

  const installed = installedForRun(program, records, runId);
  const sem = enumerate(program, target, installed);

  const observed = {};
  for (const [k, v] of Object.entries(result)) if (!RESERVED.has(k)) observed[k] = v;
  const recorded = result.readsFrom ?? {};

  // 与证据相容的执行：读值相符，且已记录的 readsFrom 不矛盾。
  const compatible = [];
  for (const o of sem.outcomes) {
    if (!Object.entries(observed).every(([k, v]) => o.regs[k] === v)) continue;
    for (const w of o.witnesses) {
      if (!Object.entries(recorded).every(([k, v]) => w.readsFrom[k] === v)) continue;
      compatible.push(w);
    }
  }

  const originKeys = new Map();
  for (const w of compatible) originKeys.set(stableStringify(w.readsFrom), w.readsFrom);
  const origins = [...originKeys.values()];

  const possibleSources = {};
  for (const read of program.reads) {
    const sources = new Set();
    for (const w of compatible) if (w.readsFrom[read.reg] !== undefined) sources.add(w.readsFrom[read.reg]);
    possibleSources[read.reg] = [...sources].sort();
  }
  const ambiguousReads = program.reads
    .map(r => r.reg)
    .filter(reg => (possibleSources[reg] ?? []).length > 1);

  const reordersSeen = [];
  for (const w of compatible) {
    for (const r of w.reorders) {
      if (!reordersSeen.some(x => stableStringify(x) === stableStringify(r))) reordersSeen.push(r);
    }
  }

  const warnings = [];
  for (const ev of records.events ?? []) {
    const w = program.writes.find(x => x.id === ev.id);
    if (!w || w.cell !== ev.write || w.value !== ev.value) {
      warnings.push(`事件 ${ev.id} 与规程中的写入不符`);
    }
  }

  const violated = violatedRequires(program, observed);
  const explained = compatible.length > 0;
  return {
    run: runId,
    target: targetName,
    installed,
    observed,
    recordedReadsFrom: recorded,
    violatedRequires: violated,
    explained,
    compatibleExecutions: compatible.length,
    compatibleOrigins: origins,
    possibleSources,
    ambiguousReads,
    reordersSeen,
    warnings,
    verdict: !explained ? 'inconsistent' : violated.length > 0 ? 'violation' : 'satisfied',
  };
}

// 为新一轮生成观察规程：装什么约束、记录什么证据，才能把仍相容的出处区分开。
export function planNext(program, records, runId) {
  const v = verifyRun(program, records, runId);
  const c = compileTarget(program, records, v.target);
  const observe = [];
  const install = [];

  if (v.ambiguousReads.length > 0) {
    observe.push({
      action: 'record-read-source',
      reads: v.ambiguousReads,
      why: `仍有 ${v.compatibleOrigins.length} 种相容的读值出处；记录这些读的来源后每种出处给出不同证据`,
    });
  }
  if (v.violatedRequires.length > 0) {
    if (c.recommendation && c.recommendation.items.length > 0) {
      install.push(...c.recommendation.items);
      observe.push({
        action: 'record-fence',
        items: c.recommendation.items,
        why: '下一轮按编译结论安装最小排序约束，并把实际生效的屏障写入验收记录',
      });
    } else if (c.undeliverable.length > 0) {
      observe.push({
        action: 'escalate-undeliverable',
        requires: c.undeliverable.map(u => u.require),
        why: '目标无法下发所需承诺，需更换目标或放宽承诺后再验证',
      });
    }
  }
  if (!v.explained) {
    observe.push({
      action: 'recheck-target-semantics',
      why: '证据在所报目标语义下不可解释；核对验收记录中该轮的语义快照与屏障，必要时重跑',
    });
  }

  return {
    run: runId,
    verdict: v.verdict,
    nextRound: { install, observe },
    distinguishing: v.compatibleOrigins.length <= 1
      ? '当前证据已只剩一种相容出处'
      : `记录 ${v.ambiguousReads.join(', ')} 的读来源即可区分 ${v.compatibleOrigins.length} 种相容出处`,
  };
}
