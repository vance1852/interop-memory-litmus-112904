# 共享通道规程的内存序编译与轨迹判定

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

事件 id 标识一次动作。readsFrom 只在实测明确时给出。设备模型由 targets 给出，它们描述合成的 reorder、fence 与 cost。要求是有限脚本内的观察承诺。

## 规程格式

```
cell    frame initial 0                 # 普通具名共享单元
atomic  ready initial 0                 # 原子标志单元（读写可带排序标注）
thread  producer { write frame=9; write ready=1 release }
thread  consumer { flag = read ready acquire; if flag==1 { data = read frame } }
require flag==1 implies data==9         # 希望保持的发布关系
```

语句：`write 单元=值 [release|acquire]`、`寄存器 = read 单元 [release|acquire]`、
`fence full|release|acquire`、`if 寄存器==值 { … }`。条件可用 `&&` 连接，`#` 为注释。

## 有限内存模型（虚构，仅用于本地合成轨迹）

目标用 `reorder` 声明允许乱序的指令对类别（store-store、store-load、load-store、load-load）。
同一线程同一段（相邻 branch/fence 之间）内，被允许且未被保留的指令对可交换执行顺序；
读取得最近一次已执行的写（初值记为 `init:<单元>`）。release 写锁住其前指令，
acquire 读锁住其后指令；屏障是控制指令，full 等待此前全部内存指令，
release 只等写、acquire 只等读。branch 只强制其条件寄存器的定义读先执行。

## 工具命令

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 `node --test` 核对交换资料，
运行 `node input.mjs` 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。
manifest.json 保存源声明和记录原始字节的 SHA-256。

```
node main.mjs [资料目录] compile <目标>    # 目标允许的读值组合、违约读写关系、最小约束建议
node main.mjs [资料目录] verify <轮次>     # 仍相容的读值出处数、是否已见违反
node main.mjs [资料目录] plan <轮次>       # 为新一轮生成能区分出处的观察规程
node main.mjs [资料目录] accept <轮次>     # 把该轮语义快照与证据写入验收记录（只增不改）
node main.mjs [资料目录] acceptance <轮次> # 查询该轮验收时实际用的目标语义与屏障
node main.mjs [资料目录] report            # 全部目标的编译结论与全部轮次的验证结论
```

资料目录缺省为 fixtures；传入同格式的另一个目录即可对另一组交换声明做同样的验证。

## 编译结论的含义

- `allowedOutcomes`：目标（未装约束时）允许的读值组合，附违反的 require 下标。
- `violationWitness`：使旧帧与新标志同时被看到的读写关系——每个读取自哪个写、由哪条乱序对放行。
- `plainSufficient`：为真时目标的普通指令已足够，声明的标注列入 `redundantDeclared`。
- `recommendation`：较弱目标需要补的排序约束。在“规程声明的标注 + 乱序点屏障”的
  搜索空间内逐一验证，取连带排除合法组合数最少者（`collateral` 为 0 即对其他交换零影响），
  平局时优先采用规程已声明的标注；成本 = 约束条数 × 目标 cost，不得超过 budgets。
- `undeliverable`：目标缺少所需原语（missing-primitive）或最低成本超预算（over-budget）时，
  明确列出无法下发的承诺。

## 轨迹验证与验收

装置可只交回部分 readsFrom，甚至只留最终读值。verify 按 runs 记录中该轮实际安装的约束
重放目标语义，给出：仍相容的读值出处（`compatibleOrigins`）、每个读的可能来源
（`possibleSources`）、是否已看到违反（`verdict` 为 violation / satisfied / inconsistent）。
证据与所报语义矛盾时判 inconsistent。plan 生成下一轮观察规程：记录哪些读的来源
（record-read-source）、安装并记录哪些屏障（record-fence），使每种相容出处给出不同证据。

验收记录写在资料目录的 acceptance.json，包含该轮的目标语义快照（含哈希）、实际屏障、
证据哈希与判定。记录只增不改：同一轮内容不同即拒绝写入，不能用后一轮的正确结果替代旧轮的证据。
