# x11 真实动作接入 MCP 与动作注册表

## 基线与交付

- 基线：`integration-20261218-1` / `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201`
- 工作分支：`feat/x11-mcp-real-actions`（基于上述提交，未创建 commit）
- 补丁：`x11-mcp-real-actions-fcf538f5.patch`
- SHA-256：`b19ae01941f4ea27f62a68b9692c8488fa4df6923ac4679087e0e699aecf8a26`
- 未修改 `release-0.2.0`、`src-0.2.0` 或共享目录中的候选产物。
- 补丁已在干净的 `fcf538f5` worktree 中通过 `git apply --check` 和实际应用验证。

## 实现内容

1. `ACTION_SPECS` 注册 `x11.click`、`x11.type_text`，MCP `action_enqueue` 的 `type` 枚举从 7 类 mock 扩展到 9 类。
2. 新增独立 MCP 工具 `x11_click`、`x11_type_text`；参数 schema 明确：
   - click：必填 `x`、`y`、`contextFingerprint`；可选 `window`、`targetId`、`button=left`。
   - type_text：必填 `text`、`contextFingerprint`；可选 `window`、`targetId`、`textMode=type|paste`。
   - 运行时校验 integer、边界、字符串长度、必填字段和未知字段。
3. 两个 x11 动作都进入真实 `PlatformActionService`：预览、确认/票据、执行前复核、xdotool 注入；不会进入旧 mock `run`。
4. 安全拒绝：
   - 点击缺指纹：MCP `-32602` / `CONTEXT_FINGERPRINT_REQUIRED`（直接 RPC 预览为策略拒绝）。
   - 密码框：`PASSWORD_TARGET`。
   - 空白/静态区域：`BLIND_CLICK`。
   - 窗口外：`CLICK_OUTSIDE_WINDOW`。
   - 窗口不匹配：`WINDOW_MISMATCH`。
   - 指纹变化：`CONTEXT_FINGERPRINT_MISMATCH` / `TARGET_CHANGED`。
   - 以上拒绝均在 xdotool 写入前返回，`performed=false`。
5. 票据严格绑定 `previewId + actionDigest + fingerprint + sessionId`：
   - 只读预检失败不扣次数、不消耗票据。
   - 跨会话返回 `-32009`。
   - 执行前目标/窗口/策略复核失败且零副作用时归还票据，可在目标恢复后重试。
   - 成功执行、已产生副作用或结果未知后不恢复票据；重放不会再次执行。
6. 审计覆盖 `action.previewed`、`action.confirmed`、`action.confirm_denied`、`action.refused`、`action.executed`；记录 digest、fingerprint、sessionId、ticketId、错误码和字符数，不记录输入正文。
7. 修复真实 AT-SPI 兼容：`getState/getStates`、活动应用/窗口按 xdotool 标题匹配、`XDG_RUNTIME_DIR` 下 `bus_<display>` 探测；静态 label/filler 不再被当作可点击目标。
8. M1 实际发行入口接入平台服务与方法表；`m1/vendor/platform` 随 M1 `vendor/` 自包含。desktop-shell 打包时从根 `platform/` 映射到 `vendor/platform`，并通过 `--platform-dir` 显式传入。

## 测试计数

| 套件 | 结果 |
|---|---:|
| Node 全量 `node --test` | 176/176 通过，0 失败 |
| M1 全量 `scripts/run-tests.mjs tests` | 224/224 通过，0 失败 |
| desktop-shell 单元测试 | 25/25 通过，0 失败 |
| Python 平台测试 | 214 项通过，1 skipped，0 失败 |
| 新增 x11 Node 回归 | 5/5 通过 |
| 真实 X11 + MCP e2e | 18/18 通过 |
| M1 vendor 桥接测试（干净基线应用补丁后） | 44/44 通过 |
| 新增补丁干净副本 Node 回归 | 5/5 通过 |

真实 e2e 的关键证据：

- `action_enqueue(type=x11.type_text)` 经 MCP 调用，Unicode 文本 `真实X11中文😀Ω-…` 完整出现在 GTK 输入框状态文件。
- `action_enqueue(type=x11.click)` 经 MCP 调用，确认后真实按钮点击计数从 0 到 1。
- 未确认点击、密码框、空白、窗外均无点击/输入副作用。
- 成功后票据/预览重放不重复点击；跨会话执行 `-32009`，原属主仍可使用。
- 审计哈希链完整，审计中不含输入正文。

## 复现命令

```bash
# 应用补丁
git checkout -b verify-x11 fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201
git apply x11-mcp-real-actions-fcf538f5.patch

# Node / Python
(cd node && node --test)
(cd platform && PYTHONPATH=. python3 -m unittest discover -s tests -t . -p 'test_*.py')

# 真实 X11（需要 DISPLAY、xdotool、python3-gi、gir1.2-gtk-3.0、python3-pyatspi）
(cd node && node scripts/e2e-x11-mcp.mjs --out /tmp/x11-e2e.json)
```

## 未测项与边界

1. 未重新构建、签名或实测新的 AppImage；只验证了源码、M1 stdio 入口、干净补丁副本和 desktop 单元测试。
2. 未在 Windows、macOS、Wayland 上执行真实注入；这些平台仍按原能力矩阵标注。
3. 未验证 GNOME/KDE 其他应用、浏览器、网银或第三方密码管理器的完整控件树；真实密码框拒绝使用自建 GTK 受控窗口。
4. 未证明官方 MCP 宿主内的标准 `confirm/request` 双向通知交互；本任务的批准通过 `action_confirm` 工具和绑定 HTTP/RPC 入口完成。
5. 真实点击后的 AT-SPI 指纹可能因焦点/状态变化而返回 `executed_unverified`，这是如实的执行后校验结果；按钮状态文件提供了独立真实副作用证据。
6. 未做剪贴板粘贴模式的真实 X11 验收；`type` 模式已实测，`paste` 仅保留既有实现与单元测试。
