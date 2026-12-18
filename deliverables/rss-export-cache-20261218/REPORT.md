# 导出全文件校验修复与 RSS 复测报告

- 基线：`integration-20261218-1` peeled commit `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201`
- 分支：`fix/rss-audit-stream-lru`
- 本轮补丁：`rss-audit-export-cache.patch`（包含前一轮 RSS 修复，可直接应用于上述基线）
- 增量补丁：`incremental-from-rss-fix.patch`（仅本轮导出缓存、metrics、文档和测试）
- 未创建 commit，未修改 `release-0.2.0`，未打包。

## 结论

`buildSessionExport → audit.verify({full:true}) → #readAllEvents/verifyEventStream` 的重复全文件读取已消除。导出专用缓存复用最近严格全量覆盖区间，只重算后续新增事件；段身份、自写状态或环形缓冲边界不能证明连续覆盖时，自动退回 `verify({full:true})`。

两组 30 分钟复测的 RSS 增量均低于 100 MiB：

- **原始节奏（未额外限速）**：+20.27 MiB，但吞吐显著升高，出现 127 个错误，错误率 0.482%，超过原 0.1% 门槛。**因此该组不能判定为功能/延迟验收通过。**
- **2.5 秒 paced 等强度参照**：+25.47 MiB，0 错误，runs=2900；RSS 目标达到，但实际负载低于基线 4131 runs，需明确强度差异。

两组的最终 HTTP `?full=1` 与独立 CLI 严格审计均通过。`?full=1`、CLI、最终验收和篡改排查仍始终全量重算，不使用导出缓存。

## 实现语义

- `verifyForExport()` 保存最近成功严格全量的结果、覆盖 seq/hash、gaps、segments 和段身份。
- 后续导出只校验覆盖点之后、仍完整保留在内存中的事件，并更新 count/head/segments/checkpoint；返回结构与随后严格全量逐字段一致。
- 已封段要求 size/mtimeNs/ctimeNs/ino/dev 不变；活跃段必须与本进程最后一次成功写入后的身份一致。外部写入、等长篡改、截断、段集合变化、覆盖点被环形缓冲裁掉或新增链校验失败，均退回全量。
- `verify({full:true})` 保持强制全量，并刷新严格覆盖缓存；`/audit/verify?full=1` 没有改用导出快捷路径。
- `/metrics` 新增 `auditExportVerify`：`calls/reused/full/fallbacks/appendedEvents`，仅用于观测。
- 同步了 `audit.mjs` 到 node/app/desktop；`service.mjs` 只在各自基线版本上增加一行 metrics，未覆盖 node/desktop 的其他定制。

## 测试

- M1：**245/245 通过**；原始 224 项名称全部保留，缺失 0。
- node 审计相关：**15/15 通过**。
- 新增导出专项 **8 项**：
  - 连续追加、空新增、覆盖点和 checkpoint 边界；
  - 轮转及活跃段 `count/bytes/lastSeq`；
  - 外部等长篡改后回退并报 `hash_mismatch`；
  - 尾部截断；
  - 环形缓冲裁掉覆盖点后回退；
  - `audit.gap`/缺头的 `complete/gaps`；
  - 真实 `/export` 与严格结果按 HTTP JSON 契约逐字段一致；
  - 未收尾会话与文件级 `unfinishedSessions/incomplete`。
- 干净基线 worktree 应用完整补丁成功，目标测试 20/20。

## 30 分钟复测

统计窗口：负载 300–600 秒与 1500–1805 秒；RSS/heap 取各窗口 60 个左右 5 秒样本的中位数，峰值为负载期采样最大值。

| 指标 | 0.2.0 full 基线 | 本轮 unpaced | 本轮 paced 2.5s |
| --- | ---: | ---: | ---: |
| runs | 4131 | **6044** | **2900** |
| operations | 18131 | 26360 | 13005 |
| RSS early | 363.38 MiB | 178.855 MiB | 156.40 MiB |
| RSS late | 548.34 MiB | 199.13 MiB | 181.87 MiB |
| **RSS 增量** | 184.96 MiB | **20.275 MiB** | **25.47 MiB** |
| RSS 峰值 | 738.52 MiB | 270.05 MiB | 234.20 MiB |
| heapUsed early | 128.61 MiB | 50.37 MiB | 31.89 MiB |
| heapUsed late | 235.04 MiB | 48.78 MiB | 42.14 MiB |
| heapUsed 增量 | 106.43 MiB | **-1.59 MiB** | **10.25 MiB** |
| heapUsed 峰值 | 439.98 MiB | 136.83 MiB | 107.09 MiB |
| 错误率 | 0 | **0.482%（127）** | **0（0）** |
| 服务退出 | code 0 | code 0 | code 0 |
| 导出失败/pending | 0 / 0 | 0 / 0 | 0 / 0 |

### unpaced 错误明细

- `http_health`：83 次 5 秒超时；
- `http_iteration`：24 次 10 秒 HTTP 超时；
- `ws_iteration`：20 次 WS 等待超时。

该组 CPU 中位数约 83.6%、p95 约 99.2%（5 vCPU 配额下 1 core=100%），吞吐显著高于基线。审计事件约 9.2 万条，周期审计最大延迟约 9.2 秒，paced 组约 58 ms。现有证据只能说明高负载下出现事件循环/IO 拥塞，不能把全部原因归因于导出缓存；本轮未进一步修改同步审计写入、anchor 或 sweep。

### 导出缓存命中

- unpaced：6,990 次调用，**6,990 reused / 0 full / 0 fallbacks**，覆盖新增 91,551 事件。
- paced：3,339 次调用，**3,339 reused / 0 full / 0 fallbacks**，覆盖新增 43,763 事件。
- 两组后台导出均全部成功，说明主分配路径已实际消除，而不是只在测试中走捷径。

## 审计结果

### unpaced

- HTTP `?full=1`：200、`ok=true`、`fileVerify.ok=true`、`complete=true`、gaps=0、unfinished=0；当时 count/lastSeq=**92031**。
- 独立 CLI：exit 0、strictOk=true、complete=true、count/lastSeq=**92543**、gaps=0、unfinished=0。
- head：`1ca4462340e395fd9e234ef4fdb20113975f1834a01821997c73acb9c4d5a27d`。

### paced

- HTTP `?full=1`：200、ok=true、complete=true、gaps=0、unfinished=0；当时 count/lastSeq=44264。
- 独立 CLI：exit 0、strictOk=true、complete=true、count/lastSeq=**44776**、gaps=0、unfinished=0。
- head：`4c3876c47c21ac92d8d5cd3bfad0ef760173bdce430216186123e82ae1ab140c`。

## 补丁 SHA-256

```text
6493bb5d8a5af5e01cf79a82624a2b01d120a8ce2eb9dc83eb0503572071e7e4  rss-audit-export-cache.patch
ecd9c253e69032a03f803690fe92598cd5f249720aeaf60a08c953352cc60d84  incremental-from-rss-fix.patch
```

全部交付文件哈希见 `SHA256SUMS`；审计大文件和关键补丁哈希见 `key-sha256.txt`。

## 未测项与下一步

- unpaced 高吞吐错误率/延迟尚未修复，不能声称完整功能验收通过。
- paced 组为 2900 runs，不是基线 4131 runs 的严格等强度复现；未通过增加重试或缩短负载掩盖差异。
- 未做真实外部进程同时写同一审计文件的对抗测试；当前单写者锁模型主要覆盖本进程外的篡改/截断，stat 身份检查不能抵抗主动伪造时间戳。
- 未运行 Android、xlly-harness、浏览器 E2E 或发布流程。
- 下一步应针对高吞吐下的同步审计 fsync、每事件 anchor 原子写和后台 sweep 做独立 profile/批量化优化，并在固定约 4000–4200 runs 的等强度下重新验证错误率和 p99；不得通过降低负载或修改错误阈值宣称通过。
