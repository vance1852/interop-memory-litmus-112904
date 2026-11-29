// acceptance.mjs — 验收记录：每一轮的目标语义快照、实际屏障与证据哈希。
// 记录只增不改：不能用后一轮的正确结果替代旧轮的证据。

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256hex, stableStringify } from './util.mjs';
import { verifyRun } from './verify.mjs';

const FILE = 'acceptance.json';

export async function loadAcceptance(dir) {
  try {
    return JSON.parse(await readFile(join(dir, FILE), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { runs: {} };
    throw e;
  }
}

// 由当前资料为一轮运行生成验收条目。
export function buildAcceptance(program, records, runId, now = () => new Date().toISOString()) {
  const v = verifyRun(program, records, runId);
  const result = records.results.find(r => r.run === runId);
  const target = records.targets[v.target];
  const semantics = { reorder: [...(target.reorder ?? [])], fences: [...(target.fences ?? [])], cost: target.cost ?? 1 };
  return {
    run: runId,
    target: v.target,
    semantics,
    semanticsHash: sha256hex(stableStringify(semantics)),
    installed: v.installed,
    evidenceHash: sha256hex(stableStringify(result)),
    verdict: {
      outcome: v.verdict,
      violatedRequires: v.violatedRequires,
      explained: v.explained,
      compatibleOrigins: v.compatibleOrigins.length,
    },
    decidedAt: now(),
  };
}

// 追加一轮验收记录。同一轮已存在且内容不同则拒绝（不可替换旧轮证据）。
export async function recordAcceptance(dir, entry) {
  const acc = await loadAcceptance(dir);
  const old = acc.runs[entry.run];
  if (old) {
    const strip = e => {
      const { decidedAt, ...rest } = e;
      return stableStringify(rest);
    };
    if (strip(old) === strip(entry)) return { recorded: false, reason: '内容相同，已存在' };
    throw new Error(`验收记录不可替换：轮次 ${entry.run} 已存在且内容不同（不能用后一轮的结果替代旧轮证据）`);
  }
  acc.runs[entry.run] = entry;
  await writeFile(join(dir, FILE), JSON.stringify(acc, null, 2) + '\n');
  return { recorded: true };
}

export async function queryAcceptance(dir, runId) {
  const acc = await loadAcceptance(dir);
  const entry = acc.runs[runId];
  if (!entry) throw new Error(`验收记录中没有轮次 ${runId}`);
  return entry;
}
