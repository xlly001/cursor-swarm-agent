# RSS 增长修复结果（integration-20261218-1）

- 日期：2026-12-18
- 基线：tag `integration-20261218-1`，peeled commit `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201`
- 分支：`fix/rss-audit-stream-lru`（工作区副本 `/workspace/cursor-swarm-agent-079ibngn/.work/skydive-rss-fix`）
- 未提交 commit；未修改 `release-0.2.0`；未打包。
- bundle SHA-256 已核对：`8e4b3be699c7ba904c0c5123bdc1c2326559d30ae24e6f0420732e4812b27930`。
- tag 对象 `56de33b759055673f0556170c08c20692110928b`，peeled 与上述 commit 一致。

## 结论

**已实施报告建议的三项最小修复，并额外修复了 allocation profile 证实的内存校验 checkpoint 回退；最终 30 分钟 RSS 增量为 104.29 MiB，仍高于 `<100 MiB` 目标，不能判定达标。**

与 0.2.0 报告的 full 组 184.96 MiB 相比，最终版下降 80.67 MiB（43.6%），峰值从 738.52 降至 609.36 MiB。按每千 run 的相关性口径从 44.77 降至 29.11 MiB/1k runs；该归一化不是线性分配证明。

最终 allocation profile 的调用栈显示，剩余最大分配路径是：

`buildSessionExport -> audit.verify({full:true}) -> #verifyGlobal -> #readAllEvents / verifyEventStream`

即每次导出仍做一次全文件内存链校验。它不属于本次三项最小修复，未在本轮扩大修改。

## 30 分钟等强度复测

方法沿用 0.2.0 `soak.mjs`：3 个 HTTP worker、2 个 WS worker、SSE、confirm、abort、每 4 次 HTTP run 一次 export、RPC batch、10 秒审计尾部查询、60 秒 `/audit/verify`；20 秒确认超时、25 ms 动作延迟、30 分钟负载。未缩短时长、未改 RSS 阈值。Node `v22.23.4`，5 vCPU，与基线一致。

统计口径：早期为负载 300–600 秒的 60 个 5 秒样本中位数，晚期为 1500–1805 秒的 60 个样本中位数。峰值为负载期 5 秒采样最大值。heapUsed 使用独立 inspector 只读采样，不触发 GC、不拍 heap snapshot。

| 指标 | 0.2.0 full 基线 | 第一版候选（仅三项修复） | 最终候选（再修 checkpoint） |
| --- | ---: | ---: | ---: |
| runs | 4131 | 3597 | 3583 |
| operations | 18131 | 15830 | 15766 |
| RSS early 中位数 | 363.38 MiB | 365.245 MiB | **350.835 MiB** |
| RSS late 中位数 | 548.34 MiB | 486.96 MiB | **455.125 MiB** |
| RSS 增量 | 184.96 MiB | 121.715 MiB | **104.29 MiB（未达标）** |
| RSS 峰值 | 738.52 MiB | 641.79 MiB | **609.36 MiB** |
| heapUsed early 中位数 | 128.61 MiB | 125.785 MiB | **100.645 MiB** |
| heapUsed late 中位数 | 235.035 MiB | 254.37 MiB | **200.06 MiB** |
| heapUsed 增量 | 106.43 MiB | 128.585 MiB | **99.415 MiB** |
| heapUsed 峰值 | 439.98 MiB | 494.82 MiB | **408.66 MiB** |
| external 增量 | 3.54 MiB | 1.82 MiB | **0.76 MiB** |
| arrayBuffers 增量 | 3.55 MiB | 1.56 MiB | **0.955 MiB** |
| 错误率 | 0 | 0 | **1 次 health 超时 / 15766 = 0.00634%** |
| 服务退出 | code 0 | code 0 | **code 0** |

最终版导出 3583 次全部成功，failed=0、pending=0。唯一错误是负载第 1105 秒的 `/health` 5 秒超时；同期没有 run/e2e、confirm、abort、WS 或审计链错误，服务未崩溃。

## 审计严格校验

最终 HTTP 验收：`GET /audit/verify?full=1`，status 200，`ok=true`、`fileVerify.ok=true`、`complete=true`、`gaps=0`、`unfinishedSessions=0`，耗时约 1.094 秒；当时 count/lastSeq=53603。

服务退出后独立 CLI：

- exit code 0；
- `ok=true`、`strictOk=true`、`complete=true`；
- count/lastSeq=54115；
- head `38f8ed133c958cfa5879b78f1bc6feebe48b603991f899e65f791f4b430e0c31`；
- gaps=0，unfinishedSessions=0。

30 次周期请求全部为 `mode=tail / fileVerify.mode=tail / sessionAnalysis=deferred`，链失败 0、非 200 为 0；周期请求最大耗时约 1.647 秒（事件循环拥塞样本，不等同于全量解析）。轻量响应明确包含 `incomplete:null`、`sessions:null`、`unfinishedSessions:null`，没有冒充完整会话对账。

## 代码改动

1. `m1/src/audit-file.mjs`
   - 新增 `verifyAuditFileStream()`：256 KiB–1 MiB 分块、`StringDecoder` 处理跨块多字节字符、carry 行、增量 SHA-256 链状态和会话/动作摘要。
   - 保留 `segments`、`sessions`、`unfinishedSessions`、anchor、gap、`sessionId`、空文件与错误返回契约。
   - 默认块大小 1 MiB；差分测试覆盖 1 字节到 1 MiB 边界。
2. `m1/src/server.mjs`
   - `/audit/verify` 默认走 `AuditFileIndex.verify({full:false})`；`?full=1`、最终验收和篡改排查保持严格全量。
   - 区分 complete/deferred/unavailable；严格全量仍因未收尾会话返回 409，巡检不把未收尾当作链损坏。
3. `m1/vendor/node-bridge/src/audit.mjs`
   - `sessionHeads` 默认上限 1024，可用 `sessionHeadLimit` 配置；LRU 命中刷新顺序。
   - 淘汰后优先从内存锚定事件恢复；文件模式可分块跨轮转段恢复，旧格式事件按完整会话派生，不从 genesis 静默重置。
   - 启动时以已验证链尾建立 checkpoint；文件模式允许 checkpoint 已离开环形缓冲时从当前首条续验，避免每次 `verify()` 重读全文件。无文件模式保留原有回退。
4. 同步逐字节一致副本：`node/src/audit.mjs`、`app/vendor/m1-src/vendor/node-bridge/src/audit.mjs`、`desktop-shell/vendor/m1/vendor/node-bridge/src/audit.mjs`。
5. 新增 3 个测试文件，共 13 项测试。

同一 58,409 事件历史审计、`checkAnchor:false` 的只读基准：旧实现约 609.8 ms / heapUsed 126.4 MiB / RSS 193.0 MiB；流式约 484.7 ms / heapUsed 52.3 MiB / RSS 108.4 MiB。单次基准，仅作量级证据。

## 测试计数

- 基线：M1 **224/224**，原有测试名称逐一保留，缺失 0。
- 最终：M1 **237/237**，fail/skip/todo 均为 0，约 30.2 秒；新增 13 项。
- node 共享审计相关：**15/15**。
- 另外完成 120 个异常/正常审计文件 × 4 种块大小 = **480 次**旧/新结果逐字段模糊差分，全部一致。
- 补丁在干净 `fcf538f` worktree 应用成功，目标测试 **20/20**。

## 补丁与校验

- 补丁：`rss-audit-stream-lru.patch`
- SHA-256：`93dbc65826d140ab75eaf1bc3e4ec4ebdfe21ed03aa4f31c0c5efcb04cc7489d`
- 应用：`git apply --check rss-audit-stream-lru.patch && git apply rss-audit-stream-lru.patch`
- 全部交付文件哈希见 `SHA256SUMS`；大文件原始审计/profile 的单独哈希见 `evidence-sha256.txt`。

## 未测项与限制

- **未达到 RSS <100 MiB**；没有宣称该性能目标已修复。
- 最终 allocation profile 是 180 秒混合负载中前 120 秒的采样，使用已有 54k 事件审计种子；用于函数/调用栈线索，不是 30 分钟 SLA 测量，也不是 retained heap 或因果证明。
- 未实施导出路径优化；未验证优化后能否低于 100 MiB，也未再跑第二轮 30 分钟。
- 未覆盖真实进程崩溃后的旧格式 LRU 恢复注入；已测正常重启、轮转、构造旧格式文件和内存/磁盘恢复。
- 未运行 Android/xiaoman、xlly-harness、浏览器 E2E、安装包/发布流程；本轮仅 M1/node 审计相关测试。
- 巡检模式不重放检查点之前的全部旧字节；旧字节篡改由后台 sweep、文件索引和 `?full=1` 检出，不能把巡检结果解释为完整对账。

## 下一步建议

优先处理 `buildSessionExport()` 中每次导出的 `audit.verify({full:true})`：复用最近一次严格校验结果但明确其覆盖区间，或按 sessionId 增量维护会话事件/链索引，避免为单个会话导出反复解析并哈希整个审计文件。保持导出内容、顺序、脱敏和审计完整性不变；设置回退判据为任何导出事件缺失/顺序变化、严格校验漏报或 p99 退化。实施后必须再跑同一 30 分钟负载，目标仍是 RSS 增量 `<100 MiB`，不得缩短时长或调整阈值。
