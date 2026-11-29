// dsl.mjs — 交换声明规程的词法、语法与静态检查。
//
// 规程文本描述一次共享内存交换（虚构有限内存模型）：
//   cell    <名> initial <整数>     普通具名共享单元
//   atomic  <名> initial <整数>     原子标志单元（其读写可带排序标注）
//   thread  <名> { 语句; 语句; … }  一方的读写、屏障与观察分支
//   require <条件> implies <条件>   希望保持的发布关系（观察承诺）
//
// 语句：
//   write <单元>=<整数> [release|acquire]     写入（可带排序标注）
//   <寄存器> = read <单元> [release|acquire]  读入寄存器
//   fence <full|release|acquire>              屏障
//   if <寄存器>==<整数> { 语句… }             观察条件分支
// 条件：<寄存器>==<整数>（可用 && 连接）。注释以 # 开头。

export class ParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ParseError';
  }
}

export function tokenize(text) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const isIdStart = c => /[A-Za-z_]/.test(c);
  const isIdChar = c => /[A-Za-z0-9_]/.test(c);
  const isDigit = c => /[0-9]/.test(c);
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '#') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '=' && text[i + 1] === '=') { tokens.push({ t: '==', line }); i += 2; continue; }
    if (c === '&' && text[i + 1] === '&') { tokens.push({ t: '&&', line }); i += 2; continue; }
    if ('{};='.includes(c)) { tokens.push({ t: c, line }); i++; continue; }
    if (isDigit(c) || (c === '-' && isDigit(text[i + 1]))) {
      let j = i + 1;
      while (j < text.length && isDigit(text[j])) j++;
      tokens.push({ t: 'num', v: Number(text.slice(i, j)), line });
      i = j;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < text.length && isIdChar(text[j])) j++;
      tokens.push({ t: 'id', v: text.slice(i, j), line });
      i = j;
      continue;
    }
    throw new ParseError(`第 ${line} 行：无法识别的字符 ${JSON.stringify(c)}`);
  }
  return tokens;
}

const MODES = new Set(['release', 'acquire']);
const FENCE_KINDS = new Set(['full', 'release', 'acquire']);

export function parseProgram(text) {
  const toks = tokenize(text);
  let p = 0;
  const at = () => toks[p];
  const fail = msg => { throw new ParseError(`第 ${at()?.line ?? '末'} 行：${msg}`); };
  const isKw = kw => at()?.t === 'id' && at().v === kw;
  const eatKw = kw => { if (!isKw(kw)) fail(`期望 ${kw}，实际 ${at() ? (at().v ?? at().t) : '文本结束'}`); p++; };
  const eatId = () => { if (at()?.t !== 'id') fail(`期望名称，实际 ${at() ? (at().v ?? at().t) : '文本结束'}`); return toks[p++].v; };
  const eatNum = () => { if (at()?.t !== 'num') fail('期望整数'); return toks[p++].v; };
  const eatSym = s => { if (at()?.t !== s) fail(`期望 ${s}`); p++; };
  const eatMode = () => {
    if (at()?.t === 'id' && MODES.has(at().v)) return toks[p++].v;
    return null;
  };

  function parseStmts() {
    const stmts = [];
    while (p < toks.length && at().t !== '}') {
      if (at().t === ';') { p++; continue; }
      if (isKw('write')) {
        p++;
        const cell = eatId();
        eatSym('=');
        const value = eatNum();
        const mode = eatMode();
        stmts.push({ kind: 'write', cell, value, mode });
      } else if (isKw('fence')) {
        p++;
        const kind = eatId();
        if (!FENCE_KINDS.has(kind)) fail(`未知屏障种类 ${kind}`);
        stmts.push({ kind: 'fence', fence: kind });
      } else if (isKw('if')) {
        p++;
        const reg = eatId();
        eatSym('==');
        const value = eatNum();
        eatSym('{');
        const body = parseStmts();
        eatSym('}');
        stmts.push({ kind: 'if', reg, value, body });
      } else if (at()?.t === 'id') {
        const reg = eatId();
        eatSym('=');
        eatKw('read');
        const cell = eatId();
        const mode = eatMode();
        stmts.push({ kind: 'read', reg, cell, mode });
      } else {
        fail(`无法识别的语句`);
      }
      if (at()?.t === ';') p++;
    }
    return stmts;
  }

  function parseCond() {
    const parts = [];
    for (;;) {
      const reg = eatId();
      eatSym('==');
      const value = eatNum();
      parts.push({ reg, value });
      if (at()?.t === '&&') { p++; continue; }
      break;
    }
    return parts;
  }

  const cells = [];
  const threads = [];
  const requires = [];
  while (p < toks.length) {
    if (isKw('cell') || isKw('atomic')) {
      const atomic = toks[p++].v === 'atomic';
      const name = eatId();
      eatKw('initial');
      const initial = eatNum();
      if (cells.some(c => c.name === name)) fail(`共享单元重复声明 ${name}`);
      cells.push({ name, atomic, initial });
    } else if (isKw('thread')) {
      p++;
      const name = eatId();
      if (threads.some(t => t.name === name)) fail(`线程重复声明 ${name}`);
      eatSym('{');
      const body = parseStmts();
      eatSym('}');
      threads.push({ name, body });
    } else if (isKw('require')) {
      p++;
      const lhs = parseCond();
      eatKw('implies');
      const rhs = parseCond();
      const text = c => c.map(x => `${x.reg}==${x.value}`).join(' && ');
      requires.push({ lhs, rhs, text: `${text(lhs)} implies ${text(rhs)}` });
    } else {
      fail(`无法识别的声明 ${at().v ?? at().t}`);
    }
  }

  // 静态检查与编号：写入按声明顺序编为 w1、w2…，读按声明顺序编为 r1、r2…。
  const cellNames = new Set(cells.map(c => c.name));
  const writes = [];
  const reads = [];
  const regOwner = new Map();
  const walk = (thread, stmts) => {
    for (const s of stmts) {
      if (s.kind === 'write') {
        if (!cellNames.has(s.cell)) throw new ParseError(`线程 ${thread} 写入未声明的单元 ${s.cell}`);
        s.id = `w${writes.length + 1}`;
        s.thread = thread;
        writes.push(s);
      } else if (s.kind === 'read') {
        if (!cellNames.has(s.cell)) throw new ParseError(`线程 ${thread} 读取未声明的单元 ${s.cell}`);
        if (regOwner.has(s.reg)) throw new ParseError(`寄存器 ${s.reg} 被多次赋值（${regOwner.get(s.reg)} 与 ${thread}）`);
        regOwner.set(s.reg, thread);
        s.id = `r${reads.length + 1}`;
        s.thread = thread;
        reads.push(s);
      } else if (s.kind === 'if') {
        walk(thread, s.body);
      }
    }
  };
  for (const t of threads) walk(t.name, t.body);

  const definedRegs = new Set(reads.map(r => r.reg));
  const checkCondRegs = (conds, where) => {
    for (const c of conds) {
      if (!definedRegs.has(c.reg)) throw new ParseError(`${where} 引用了未被读取的寄存器 ${c.reg}`);
    }
  };
  const walkBranchRegs = stmts => {
    for (const s of stmts) {
      if (s.kind === 'if') {
        if (!definedRegs.has(s.reg)) throw new ParseError(`if 条件引用了未被读取的寄存器 ${s.reg}`);
        walkBranchRegs(s.body);
      }
    }
  };
  for (const t of threads) walkBranchRegs(t.body);
  requires.forEach((r, i) => { checkCondRegs(r.lhs, `require 第 ${i + 1} 条前件`); checkCondRegs(r.rhs, `require 第 ${i + 1} 条后件`); });

  // 规程声明的排序标注，编译时作为候选约束项。
  const declaredItems = [];
  for (const w of writes) if (w.mode) declaredItems.push(`${w.mode}@${w.id}`);
  for (const r of reads) if (r.mode) declaredItems.push(`${r.mode}@${r.reg}`);

  return { cells, threads, requires, writes, reads, declaredItems };
}
