# 展馆失物封签交接册

两个展馆柜台可以离线核对自有封签册和合成物品的展示记录。输入是拾获、封存、发运、到柜、申领、盘点及签收，输出包括各时点的保管状态、可核对的接收依据，以及能在另一台机器离线复算的签收证明。柜台、物品和请求都使用演习编号。

## 运行

使用 Node.js 22.15 至 22.x。安装锁文件中的依赖后，运行 `npm test`、`npm run build`、`npm run acceptance`。`npm run acceptance:day` 会生成不少于 64 MiB 的一天封签册原件（约 1700 册、29 万条记录、4 万余件物品，字段按封签预算填充），在全新子进程中执行完整核对，并逐项实测每个复核进程的峰值常驻内存（/proc VmHWM 与 `resourceUsage.maxRSS` 取大）不超过 128 MiB；随后按“暂停 24 批 → 每批 32 册的有界子进程续跑 → 新进程 `day status` 定稿”的交班流程复算，要求续跑证明与一次跑完完全相同，最后封存并离线核验 DAYC1 证明。批处理流按固定行数触发可选 GC（验收子进程带 `--expose-gc` 并设 `DAY_GC_EVERY=256`、`MALLOC_ARENA_MAX=2`；普通运行无 `--expose-gc` 时 GC 调用为空操作，可用 `DAY_GC_EVERY` 调整），使常驻内存贴合小型活状态。使用 `npm run counter -- --help` 查看命令。命令输出 JSON，业务或输入错误返回非零退出码。

`pack COUNTER PACKET EVENTS_JSON OUTPUT` 将 JSON 事件列表写成封签册。`inspect PACKET` 显示采用的目录、每项记录的位置及检测结果。分别用 `desk`、`match`、`holding` 和 `movements` 按分钟核对状态、请求、待取物品和交接。用 `counts` 对比窗口内的盘点状态，或用 `discovery` 查看一件物品从何处拾获、在哪一刻被报告缺失。`witness` 接收已有签收的原件，`verify` 读取该证明并离线复算。`examples/acceptance.ts` 给出可运行的交接示例。

## 一天归档的分批核对与续跑

一天的册子可能有数百上千个、总量远超单次读取预算。`day` 命令组把“一天”作为一个可续跑的核对任务：原件逐册解析，规范化记录与来源位置写入状态目录下的 `day.sqlite`（事务按批提交，进程被 kill -9 时未提交的批由 SQLite 日志回滚，重跑只处理未 durable 的来源），最终在磁盘上完成去重、册号重用、事件号冲突、同分钟顺序冲突的全局对账，再以流式有序重放得到与 `assemble + replay` 相同的结论。内存只保留每件物品的紧凑当前状态，不随原件条数线性增长；SQLite 页缓存与临时排序均受限并落盘。

```
day init STATE --counter C --day DAY --minute M [--policy POLICY.JSON]
day add STATE PATH…                 # PATH 可以是册子文件或递归扫描的目录
day ingest STATE [--max-batches N]  # 只处理新件/变更件/重试件，每批一个检查点
day status STATE [--full]            # 按当前已入库原件实时给出结清/等待视图（partial 表示仍有来件）
day resume STATE [--full]           # 处理完所有待处理来源并写出 report.json
day report STATE [--full]           # 对当前检查点定稿并写 report.json
day run STATE --counter C --day DAY --minute M [--policy F] PATH_OR_DIR… [--full]
day retry STATE [--path PATH]… [--all-failed]
day quarantine STATE PATH           # 把冲突旧册移出本次核对的活跃名册（原件保留）
day include STATE PATH
day propose STATE ITEM REQUEST [--minute M]   # 记录绑定输入代次的暂定签收依据
day decisions STATE                 # 查看暂定/确认/失效结论及失效原因
day issues STATE [--limit N]        # 全部拒收原因、拒绝事件与截断/损坏来源定位
day cert STATE [CERT_OUTPUT]        # 对当日报告与名册生成 DAYC1 证明
day verify-cert CERT [--state STATE | --sources DIR]
```

可继续状态的 JSON 中：`settlement.signoffs` 是经原件 `collect` 重放确认的最终签收；`settlement.handovers` 与 `handovers` 列出每次移交的 `arrived/traveling/overdue` 及收发依据位置；`waiting` 与 `windows` 逐项给出仍等来件的记录和时间窗（未封签、缺近期 seen 盘点、盘点 absent、等接收、接收逾期、等合格申领）；`blockedSources` 给出截断/损坏/不可读册的路径、故障种类与字节偏移，可用 `inspect` 单独定位，补来完整册后同路径自动重处理，或用 `day retry` 安全重试（同一坏字节重复重试不会重复记账）。

交班补回前半天的盘点或移交会改变领取依据时，`day propose` 记录的暂定结论绑定当时的输入代次与匹配证明；每次定稿都用当前全部原件重算，依据变化的暂定结论被标记为 `invalidated` 并附原因（如 `basis-changed:...:absence`），绝不会被保留成最终签收；只有当前重放接受的 `collect` 才进入 `signoffs`，并可继续用既有 `witness` 对该物品的几份材料生成离线签收证明。`day cert` 的 DAYC1 证明包含策略、截止分钟、名册摘要和规范化报告指纹，`day verify-cert --sources DIR` 可在另一台机器用同一批原件重新复算比对。



## 记录规则

事件时间是从 1 开始的合成分钟。事件和物品的编号各自以小写字母开头，只含小写字母、数字及连接号。封签不得在另一件物品上登记。发运记录给出来源柜台、接收柜台、封签、接收的最后一分钟。收到相符的接收记录后，持有柜台才改变。盘点核对对应封签，报告缺失时暂停签收；在接收柜台重新看到封签后可继续处理。

申领时按所属类别、颜色和描述特征核对。只有一个合格候选时才生成可用的匹配凭据。签收时重新评估候选与请求有效期，并检查同一封签的近期盘点。已签收的物品不再进入待领状态。策略字段是 `minimumMarks`、`requestMinutes`、`countMinutes` 和 `transferMinutes`。示例值分别为 2、90、15 和 120。

封签册开头记录柜台与册号。目录记录每项原件的位置、长度和摘要，目录本身也有摘要。整个目录无效时拒绝该册。目录可信且全部册体齐全时，单项记录损坏只影响对应记录。相同原件的重送可识别，重用册号或事件号但内容不同会产生拒收原因。同一物品同一分钟若出现多个不同事件，也会产生明确的顺序冲突。字节预算、记录条数和字段长度受限。摘要用于离线一致性校验，接收端另行核对来源。

签收证明封存复算时的策略、截止分钟、原始来件和结果。核验先检查包及原件的完整性，再用同一批原件重放并逐项比较结果。签收证明只引用演习登记数据，不含个人身份资料。
