# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

独立复检时，记录核查的人、对应的试贴动作及层原件。用 `reinspect` 整理每件的独立复检结果。`send-show` 只放行已独立复检的展示材料，`receive-show` 可以按接收点打开交接件并核对结果。摘要校验用于发现来件变化。

## 中途交接与跨班次重开

试贴活动可能中途停办，下一班接手时材料目录已补过数次。`pack-handoff` 把一班已核对的动作、部件状态、独立复检单和当时的材料目录写成可交接的 `KHD1` 进度件（班次动作哈希链 + 整体摘要）；`handoff` 在无旧进程内存的新进程中只读核对该进度；`resume` 对照新到目录登记撤下/替代/补到事件，从最后可核对状态继续本班动作并写出下一版进度。

```
pack-handoff BOARD ARRIVALS PARTICIPANT ACTIONS HANDOFF_OUT [NOTES]
handoff HANDOFF
resume HANDOFF ARRIVALS PARTICIPANT ACTIONS [HANDOFF_OUT] [NOTES]
partial-credential BOARD ARRIVALS PARTICIPANT ACTIONS NOTES OUT
handoff-explain UNINTERRUPTED_RECEIPT HANDOFF
```

语义约定：

- 动作文件支持完整 JSON 数组与逐行 JSONL。末尾若有一条只写了一半的记录，丢弃该条并停在最后一条可核对动作，`truncation` 与 `impact` 会指出未完成部件、待办（安装/复检）及依赖它的上层部件；非末尾记录损坏仍然报错。
- 暂停期间被撤下的原件记入材料变动；其对应的早期动作标记为 `withdrawn-material`，保留在审计链中但不参与之后的状态与复核，相关旧复检单一并失效。之后收到的同版替代原件按新指纹重建该层进度（重新安装并复检）。
- 指纹与依赖均未变化的同版部件，其已获独立复检的结论跨班次保留（`preserved`），不会因其他层换料而被全量清空。
- `resume`/`pack-handoff` 的返回含 `plan`、`outcome`、`inspection`、`clearances`、`changes`、`superseded`、`truncations`、`impact`、`rework`、`reads` 与链摘要；`handoff-explain` 用同一份最终原件的不中断凭据对照重开进度，逐条列出材料变动、作废动作、保留复检、失效复检、半写中断与最终收敛结论。
- 已完成但尚未整版完工的部件，可用 `partial-credential` 出具 `KPC1` 部分展示凭据（内嵌该班次动作、复检单与原件，只覆盖已独立复检通过的部件），再用原有 `send-show` 打包、`receive-show` 在任意新进程按接收点重开；`send-show`/`receive-show` 同时识别 `KRC1` 完整凭据与 `KPC1` 部分凭据。
- 累计上万条动作时，早期已确认且依赖未变的动作只存在于交接件的哈希链与记录中，重开不再读取旧班次的整批原件；`resume` 只读取本次显式给出的当前到件目录与本班动作，并仍执行完整复算与字节/数量范围限制（动作批次 16 MiB、交接件 32 MiB、到件总量沿用 `MAX_SOURCE_BYTES`）。

`npm run acceptance-handoff` 用相同的最终原件分别办理一次不中断试贴和一次跨三班、含换底材与半写尾条的重开试贴，并在全新 CLI 子进程中重开一班已完成部分的展示凭据、输出差异解释与收敛结论。`tests/handoff.test.ts` 另含一万条记录跨十个班次、删除旧批次原件后由新进程 `resume` 的规模与读取范围核验。命令别名：`save-handoff`/`checkpoint` 等同 `pack-handoff`，`open-handoff`/`handoff-view`/`progress` 等同 `handoff`，`continue`/`reopen-handoff` 等同 `resume`，`handoff-credential` 等同 `partial-credential`，`reopen-diff` 等同 `handoff-explain`。
