// main.mjs — 命令行入口：目标编译、轨迹验证、下一轮观察规程、验收记录。
//
// 用法：node main.mjs [资料目录] <命令> [参数]
//   compile <目标>     目标允许的读值组合、违约读写关系、最小约束建议
//   verify <轮次>      该轮证据的相容出处数、是否已见违反
//   plan <轮次>        为新一轮生成能区分出处的观察规程
//   accept <轮次>      把该轮的语义快照与证据写入验收记录（只增不改）
//   acceptance <轮次>  查询该轮验收记录
//   report             全部目标的编译结论与全部轮次的验证结论
// 资料目录缺省为 fixtures；换成同格式的另一组交换声明目录即可同样验证。

import { readInput } from './input.mjs';
import { parseProgram } from './dsl.mjs';
import { compileTarget } from './compile.mjs';
import { verifyRun, planNext } from './verify.mjs';
import { buildAcceptance, queryAcceptance, recordAcceptance } from './acceptance.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMANDS = new Set(['compile', 'verify', 'plan', 'accept', 'acceptance', 'report']);

async function main(argv) {
  let dir = 'fixtures';
  let args = argv.slice(2);
  if (args.length && !COMMANDS.has(args[0])) {
    dir = args[0];
    args = args.slice(1);
  }
  const [cmd, ...rest] = args;
  if (!cmd || !COMMANDS.has(cmd)) {
    console.error('用法：node main.mjs [资料目录] <compile|verify|plan|accept|acceptance|report> [参数]');
    process.exitCode = 2;
    return;
  }
  const { source, records } = await readInput(dir);
  const program = parseProgram(source.toString('utf8'));
  const print = x => console.log(JSON.stringify(x, null, 2));

  if (cmd === 'compile') {
    if (!rest[0]) throw new Error('compile 需要目标名');
    print(compileTarget(program, records, rest[0]));
  } else if (cmd === 'verify') {
    if (!rest[0]) throw new Error('verify 需要轮次名');
    print(verifyRun(program, records, rest[0]));
  } else if (cmd === 'plan') {
    if (!rest[0]) throw new Error('plan 需要轮次名');
    print(planNext(program, records, rest[0]));
  } else if (cmd === 'accept') {
    if (!rest[0]) throw new Error('accept 需要轮次名');
    const entry = buildAcceptance(program, records, rest[0]);
    const res = await recordAcceptance(dir, entry);
    print({ ...res, entry });
  } else if (cmd === 'acceptance') {
    if (!rest[0]) throw new Error('acceptance 需要轮次名');
    print(await queryAcceptance(dir, rest[0]));
  } else if (cmd === 'report') {
    print({
      targets: Object.fromEntries(Object.keys(records.targets ?? {}).map(t => [t, compileTarget(program, records, t)])),
      runs: Object.fromEntries((records.results ?? []).map(r => [r.run, verifyRun(program, records, r.run)])),
      plans: Object.fromEntries((records.results ?? []).map(r => [r.run, planNext(program, records, r.run)])),
    });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

export { main };
