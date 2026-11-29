// model.mjs — 虚构有限内存模型的执行枚举。
//
// 模型约定（仅适用于本工具的合成轨迹，非任何真实硬件）：
//   * 每个线程的语句展开为线性指令序列；if 编译为 branch（条件不成立跳过整段）。
//   * 目标用 reorder 列表声明允许乱序的指令对类别：
//     store-store、store-load、load-store、load-load。
//     同一线程内、同一“段”（相邻 branch/fence 之间）的内存指令对，
//     若类别被目标允许且未被排序约束保留，则可以先执行后者。
//   * 排序约束（installed 列表）：
//     - 标注 release 的写：之前的指令不得排到它之后；
//     - 标注 acquire 的读：之后的指令不得排到它之前；//     - fence:full    之前的所有内存指令执行完后屏障才能执行；
//     - fence:release 只等之前的写；fence:acquire 只等之前的读；
//     - 屏障是控制指令，其后的指令一律等屏障执行。
//   * branch 是控制指令，只强制其条件寄存器的定义读先执行；
//     其余内存指令不被 branch 强制排序。
//   * 读取最近一次已执行的写（初值视为 init:<单元> 的写），全局交错即所见。
//
// installed 列表的词表：
//   ordinary                 不启用任何约束（占位记号）
//   release / acquire        启用规程中全部该类标注
//   release@w2 / acquire@flag 启用指定的一条声明标注
//   fence:<种类>@<线程>:<位置> 在线程展开序列的位置前插入屏障

import { stableStringify } from './util.mjs';

const MAX_STATES = 100000;

// 把线程体展开为线性指令序列。
export function flatten(program) {
  return program.threads.map(th => {
    const instrs = [];
    const emit = stmts => {
      for (const s of stmts) {
        if (s.kind === 'write') {
          instrs.push({ op: 'write', id: s.id, cell: s.cell, value: s.value, declaredMode: s.mode });
        } else if (s.kind === 'read') {
          instrs.push({ op: 'read', id: s.id, reg: s.reg, cell: s.cell, declaredMode: s.mode });
        } else if (s.kind === 'fence') {
          instrs.push({ op: 'fence', fence: s.fence, id: `fence:${s.fence}@${th.name}` });
        } else if (s.kind === 'if') {
          const at = instrs.length;
          instrs.push({ op: 'branch', reg: s.reg, value: s.value, elseAddr: -1, id: `branch@${th.name}:${at}` });
          emit(s.body);
          instrs[at].elseAddr = instrs.length;
        }
      }
    };
    emit(th.body);
    return { name: th.name, instrs };
  });
}

// 解析 installed 列表：返回生效标注（指令 id/寄存器 → 排序模式）与待插入屏障。
export function resolveInstalled(program, installed) {
  const tokens = new Set(installed ?? []);
  const modes = new Map();
  const activate = (mode, key) => {
    if (tokens.has(`${mode}@${key}`) || tokens.has(mode)) modes.set(key, mode);
  };
  for (const w of program.writes) if (w.mode) activate(w.mode, w.id);
  for (const r of program.reads) if (r.mode) activate(r.mode, r.reg);
  const fences = [];
  const known = new Set(['ordinary', 'release', 'acquire']);
  for (const w of program.writes) if (w.mode) known.add(`${w.mode}@${w.id}`);
  for (const r of program.reads) if (r.mode) known.add(`${r.mode}@${r.reg}`);
  const unknown = [];
  for (const it of tokens) {
    const m = /^fence:(\w+)@([^:]+):(\d+)$/.exec(it);
    if (m) {
      fences.push({ kind: m[1], thread: m[2], idx: Number(m[3]) });
    } else if (!known.has(it)) {
      unknown.push(it);
    }
  }
  return { modes, fences, unknown };
}

const isMem = ins => ins.op === 'read' || ins.op === 'write';
const isCtrl = ins => ins.op === 'branch' || ins.op === 'fence';
const pairClass = (a, b) => `${a.op === 'write' ? 'store' : 'load'}-${b.op === 'write' ? 'store' : 'load'}`;

// 构造带静态分析的线程指令表（应用 installed 约束后）。
function buildThreads(program, target, installed) {
  const { modes, fences, unknown } = resolveInstalled(program, installed);
  if (unknown.length) throw new Error(`installed 含未知约束项：${unknown.join(', ')}`);
  const reorder = new Set(target.reorder ?? []);
  const flat = flatten(program);
  for (const th of flat) {
    for (const ins of th.instrs) {
      if (ins.op === 'write') ins.mode = modes.get(ins.id) ?? null;
      else if (ins.op === 'read') ins.mode = modes.get(ins.reg) ?? null;
    }
    const inserts = fences
      .filter(f => f.thread === th.name)
      .sort((a, b) => b.idx - a.idx);
    for (const f of inserts) {
      if (f.idx < 0 || f.idx > th.instrs.length) throw new Error(`屏障插入位置越界：fence:${f.kind}@${f.thread}:${f.idx}`);
      th.instrs.splice(f.idx, 0, { op: 'fence', fence: f.kind, id: `fence:${f.kind}@${th.name}:${f.idx}` });
    }
    // 静态分析：控制指令前驱、同段内存前驱、保留边、屏障等待集、分支定义读。
    const n = th.instrs.length;
    th.ctrlBefore = Array.from({ length: n }, () => []);
    th.blockers = Array.from({ length: n }, () => []);
    th.drain = Array.from({ length: n }, () => []);
    th.defRead = new Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const ins = th.instrs[i];
      for (let j = 0; j < i; j++) if (isCtrl(th.instrs[j])) th.ctrlBefore[i].push(j);
      if (isMem(ins)) {
        for (let j = i - 1; j >= 0; j--) {
          const prev = th.instrs[j];
          if (isCtrl(prev)) break;
          if (!isMem(prev)) continue;
          // 保留边：acquire 读锁住其后指令；release 写锁住其前指令；
          // 否则仅当目标不允许该类乱序时保留程序顺序。
          const preserved =
            prev.mode === 'acquire' ||
            ins.mode === 'release' ||
            !reorder.has(pairClass(prev, ins));
          if (preserved) th.blockers[i].push(j);
        }
      } else if (ins.op === 'fence') {
        for (let j = 0; j < i; j++) {
          const prev = th.instrs[j];
          if (!isMem(prev)) continue;
          if (ins.fence === 'full') th.drain[i].push(j);
          else if (ins.fence === 'release' && prev.op === 'write') th.drain[i].push(j);
          else if (ins.fence === 'acquire' && prev.op === 'read') th.drain[i].push(j);
        }
      } else if (ins.op === 'branch') {
        for (let j = i - 1; j >= 0; j--) {
          const prev = th.instrs[j];
          if (prev.op === 'read' && prev.reg === ins.reg) { th.defRead[i] = j; break; }
        }
      }
    }
  }
  return flat;
}

function doneWith(state, t, i) {
  return state.done[t][i] || state.skipped[t][i];
}

function eligible(th, ti, i, state) {
  const ins = th.instrs[i];
  if (doneWith(state, ti, i)) return false;
  for (const c of th.ctrlBefore[i]) if (!doneWith(state, ti, c)) return false;
  if (isMem(ins)) {
    for (const b of th.blockers[i]) if (!doneWith(state, ti, b)) return false;
  } else if (ins.op === 'fence') {
    for (const d of th.drain[i]) if (!doneWith(state, ti, d)) return false;
  } else if (ins.op === 'branch') {
    const d = th.defRead[i];
    if (d >= 0 && !doneWith(state, ti, d)) return false;
  }
  return true;
}

function cloneState(state) {
  return {
    done: state.done.map(a => a.slice()),
    skipped: state.skipped.map(a => a.slice()),
    mem: { ...state.mem },
    regs: { ...state.regs },
    readsFrom: { ...state.readsFrom },
    reorders: state.reorders.slice(),
  };
}

function stateKey(state) {
  let k = '';
  for (let t = 0; t < state.done.length; t++) {
    for (let i = 0; i < state.done[t].length; i++) {
      k += state.done[t][i] ? '1' : state.skipped[t][i] ? 's' : '0';
    }
    k += '.';
  }
  k += stableStringify(state.mem) + stableStringify(state.regs) +
    stableStringify(state.readsFrom) + stableStringify(state.reorders);
  return k;
}

// 枚举目标语义下（应用 installed 后）的全部执行。
// 返回 { outcomes: [{regs, witnesses: [{readsFrom, reorders, finalMem}]}], executions }。
export function enumerate(program, target, installed = []) {
  const threads = buildThreads(program, target, installed);
  const initMem = {};
  for (const c of program.cells) initMem[c.name] = { value: c.initial, writer: `init:${c.name}` };
  const outcomes = new Map();
  const seen = new Set();
  let executions = 0;
  let states = 0;

  const initial = {
    done: threads.map(th => th.instrs.map(() => false)),
    skipped: threads.map(th => th.instrs.map(() => false)),
    mem: initMem,
    regs: {},
    readsFrom: {},
    reorders: [],
  };

  function record(state) {
    executions++;
    const regs = {};
    for (const k of Object.keys(state.regs).sort()) regs[k] = state.regs[k];
    const finalMem = {};
    for (const k of Object.keys(state.mem).sort()) finalMem[k] = state.mem[k].value;
    const witness = {
      readsFrom: { ...state.readsFrom },
      reorders: state.reorders.slice(),
      finalMem,
    };
    const okey = stableStringify(regs);
    if (!outcomes.has(okey)) outcomes.set(okey, { regs, witnesses: new Map() });
    const witnesses = outcomes.get(okey).witnesses;
    const wkey = stableStringify(witness.readsFrom) + '|' + stableStringify(witness.reorders);
    if (!witnesses.has(wkey)) witnesses.set(wkey, witness);
  }

  function step(state) {
    if (++states > MAX_STATES) throw new Error(`有限模型状态数超过上限 ${MAX_STATES}`);
    const key = stateKey(state);
    if (seen.has(key)) return;
    seen.add(key);
    let any = false;
    let allDone = true;
    for (let ti = 0; ti < threads.length; ti++) {
      const th = threads[ti];
      for (let i = 0; i < th.instrs.length; i++) {
        if (!doneWith(state, ti, i)) allDone = false;
        if (!eligible(th, ti, i, state)) continue;
        any = true;
        const ins = th.instrs[i];
        const next = cloneState(state);
        next.done[ti][i] = true;
        if (ins.op === 'write') {
          next.mem = { ...next.mem, [ins.cell]: { value: ins.value, writer: ins.id } };
        } else if (ins.op === 'read') {
          const src = next.mem[ins.cell];
          next.regs[ins.reg] = src.value;
          next.readsFrom[ins.reg] = src.writer;
        } else if (ins.op === 'branch') {
          if (next.regs[ins.reg] !== ins.value) {
            for (let k = i + 1; k < ins.elseAddr; k++) next.skipped[ti][k] = true;
          }
        }
        if (isMem(ins)) {
          // 记录本轮执行暴露的乱序对：程序顺序在前却后执行的内存指令对。
          for (let j = 0; j < th.instrs.length; j++) {
            if (j <= i || !isMem(th.instrs[j])) continue;
            if (!state.done[ti][j]) continue;
            const pair = {
              thread: th.name,
              earlier: ins.id,
              later: th.instrs[j].id,
              class: pairClass(ins, th.instrs[j]),
            };
            if (!next.reorders.some(r => stableStringify(r) === stableStringify(pair))) {
              next.reorders.push(pair);
            }
          }
        }
        step(next);
      }
    }
    if (!any) {
      if (!allDone) throw new Error('执行陷入僵局：存在永远无法调度的指令（规程可能有误）');
      record(state);
    }
  }

  step(initial);
  return {
    outcomes: [...outcomes.values()].map(o => ({ regs: o.regs, witnesses: [...o.witnesses.values()] })),
    executions,
  };
}

// 判定一组寄存器值违反了哪些 require（返回下标列表）。
export function violatedRequires(program, regs) {
  const holds = conds => conds.every(c => regs[c.reg] === c.value);
  const out = [];
  program.requires.forEach((r, i) => {
    if (holds(r.lhs) && !holds(r.rhs)) out.push(i);
  });
  return out;
}
