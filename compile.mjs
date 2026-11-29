// compile.mjs — 目标编译：说明目标允许的读值组合、指认违约的读写关系、
// 判定普通指令是否足够，并为较弱目标选择可证明最少影响其他交换的排序约束。

import { enumerate, flatten, violatedRequires } from './model.mjs';
import { stableStringify } from './util.mjs';

const isMem = ins => ins.op === 'read' || ins.op === 'write';
const pairClass = (a, b) => `${a.op === 'write' ? 'store' : 'load'}-${b.op === 'write' ? 'store' : 'load'}`;

// 每个内存指令若与某个同段前驱构成目标允许乱序的对，
// 则在其位置前提供各种类屏障的插入选项（插在 i 前即可隔开全部此类前驱）。
function fenceOptions(program, target) {
  const reorder = new Set(target.reorder ?? []);
  const opts = [];
  for (const th of flatten(program)) {
    for (let i = 0; i < th.instrs.length; i++) {
      const ins = th.instrs[i];
      if (!isMem(ins)) continue;
      let reorderable = false;
      for (let j = i - 1; j >= 0; j--) {
        const prev = th.instrs[j];
        if (prev.op === 'branch' || prev.op === 'fence') break;
        if (isMem(prev) && reorder.has(pairClass(prev, ins))) { reorderable = true; break; }
      }
      if (reorderable) {
        for (const kind of ['release', 'acquire', 'full']) {
          opts.push({ item: `fence:${kind}@${th.name}:${i}`, kind });
        }
      }
    }
  }
  return opts;
}

function* combinations(items, size, start = 0, prefix = []) {
  if (prefix.length === size) { yield prefix; return; }
  for (let i = start; i <= items.length - (size - prefix.length); i++) {
    yield* combinations(items, size, i + 1, [...prefix, items[i]]);
  }
}

// 编译一份规程到一个目标。records 提供 targets 与 budgets。
export function compileTarget(program, records, targetName) {
  const target = records.targets?.[targetName];
  if (!target) throw new Error(`未知目标 ${targetName}`);
  const budget = records.budgets?.[targetName] ?? Infinity;
  const unitCost = target.cost ?? 1;
  const available = new Set(target.fences ?? []);

  const base = enumerate(program, target, []);
  const outcomes = base.outcomes.map(o => ({
    regs: o.regs,
    witnesses: o.witnesses,
    violates: violatedRequires(program, o.regs),
  }));
  const bad = outcomes.filter(o => o.violates.length > 0);

  const report = {
    target: targetName,
    semantics: { reorder: [...(target.reorder ?? [])], fences: [...(target.fences ?? [])], cost: unitCost },
    budget: budget === Infinity ? null : budget,
    declaredItems: [...program.declaredItems],
    allowedOutcomes: outcomes.map(o => ({ regs: o.regs, violates: o.violates })),
    violations: bad.map(o => ({ regs: o.regs, requires: o.violates })),
  };

  if (bad.length === 0) {
    // 普通指令已足够：目标本身保持全部发布关系，声明的标注均属冗余。
    report.plainSufficient = true;
    report.recommendation = { items: [], cost: 0, collateral: 0, note: '普通指令已足够，无需安装任何排序约束' };
    report.redundantDeclared = [...program.declaredItems];
    report.undeliverable = [];
    return report;
  }
  report.plainSufficient = false;

  // 指认违约的读写关系：哪个读从哪个写取值、由哪条乱序对放行。
  const w = bad[0];
  const wit = w.witnesses[0];
  report.violationWitness = {
    outcome: w.regs,
    readsFrom: wit.readsFrom,
    reorders: wit.reorders,
    requires: w.violates,
  };

  // 候选约束菜单：规程已声明的标注（目标具备对应原语者）
  // 加上在可乱序对之间插入屏障的选项。
  const menu = [];
  const unavailableDeclared = [];
  for (const it of program.declaredItems) {
    const kind = it.split('@')[0];
    if (available.has(kind)) menu.push(it);
    else unavailableDeclared.push(it);
  }
  for (const opt of fenceOptions(program, target)) {
    if (available.has(opt.kind)) menu.push(opt.item);
  }
  const items = [...new Set(menu)].sort();
  if (unavailableDeclared.length) report.unavailableDeclared = unavailableDeclared;

  // 子集搜索：在菜单内找能消除全部违约组合的约束集，
  // 以“连带排除的合法组合数”衡量对其他交换的影响，取可证明最小者。
  const goodKeys = new Set(outcomes.filter(o => o.violates.length === 0).map(o => stableStringify(o.regs)));
  let best = null;
  let cheapestFeasible = null;
  let checked = 0;
  for (let size = 0; size <= items.length; size++) {
    for (const subset of combinations(items, size)) {
      checked++;
      const res = enumerate(program, target, subset);
      const stillBad = res.outcomes.some(o => violatedRequires(program, o.regs).length > 0);
      if (stillBad) continue;
      const cost = subset.length * unitCost;
      const newKeys = new Set(res.outcomes.map(o => stableStringify(o.regs)));
      let collateral = 0;
      for (const k of goodKeys) if (!newKeys.has(k)) collateral++;
      // 平局时优先采用规程已声明的标注，其次才是新插入的屏障。
      const nonDeclared = subset.filter(it => !program.declaredItems.includes(it)).length;
      const cand = { items: subset, cost, collateral, nonDeclared };
      if (!cheapestFeasible || cost < cheapestFeasible.cost) cheapestFeasible = cand;
      if (cost > budget) continue;
      if (!best ||
        cand.collateral < best.collateral ||
        (cand.collateral === best.collateral && cand.items.length < best.items.length) ||
        (cand.collateral === best.collateral && cand.items.length === best.items.length && cand.nonDeclared < best.nonDeclared)) {
        best = cand;
      }
    }
    if (best && best.collateral === 0 && best.items.length <= size) break;
  }
  report.candidatesChecked = checked;

  if (best) {
    report.recommendation = {
      items: best.items,
      cost: best.cost,
      collateral: best.collateral,
      note: best.collateral === 0
        ? '对其他交换零影响（已在声明标注与乱序点屏障的搜索空间内逐一验证）'
        : `最少连带影响：额外排除 ${best.collateral} 种合法读值组合`,
    };
    report.redundantDeclared = program.declaredItems.filter(
      d => !best.items.includes(d) && !unavailableDeclared.includes(d));
    report.undeliverable = [];
  } else {
    // 目标没有所需原语或成本过高：明确哪组承诺无法下发。
    report.recommendation = null;
    report.undeliverable = [...new Set(bad.flatMap(o => o.violates))].map(i => ({
      require: program.requires[i].text,
      reason: cheapestFeasible ? 'over-budget' : 'missing-primitive',
      detail: cheapestFeasible
        ? `最低可行成本 ${cheapestFeasible.cost} 超出预算 ${budget === Infinity ? '∞' : budget}`
        : '目标缺少所需排序原语，菜单内无任何可行约束',
    }));
  }
  return report;
}
