# Windows 10/11 x64 动作层交付报告

## 1. 基线与版本

- 目标仓库：xlly-harness / skydive 集成线。
- 指定基线：`integration-20261218-1`，commit `fcf538f56ab4a13a14cb37f7e5b7b9b6e3aa4201`。
- 工作分支：`fix/windows-action-layer-m1`。
- 最终 HEAD：`cd16b61a0b4dbb5e9b2f6f0f4fa0ae4f7b2196aa`。
- 本地提交：
  - `b0fcb03aed556484dd3ebf7c7afe8b690b078177`：Windows 动作层主体加固。
  - `cd16b61a0b4dbb5e9b2f6f0f4fa0ae4f7b2196aa`：Win32 ABI、执行前状态复核与启动兼容修正。
- 变更规模：18 个文件，`+2077 / -123`。
- 未修改、未切换、未发布 `release-0.2.0`；未执行 push 或远端发布。

基线获取说明：指定的前置 bundle 虽通过 SHA-256 校验，但缺少前置提交 `8301be16edbdf38d1b9cbb121d9450d06de4bc08`，无法独立 fetch；其中同名 tag 指向 `56de33b759055673f0556170c08c20692110928b`，并非指定的 `fcf538f`。最终从共享历史仓库取得并核对了指定的 `fcf538f`，所有补丁均以该提交为前置。

## 2. 交付内容

- `0001-feat-platform-harden-Windows-action-layer.patch`：第一笔 format-patch。
- `0002-fix-platform-verify-Win32-ABI-and-pre-injection-stat.patch`：第二笔 format-patch。
- `windows-action-layer-m1-full.diff`：从 `fcf538f` 到最终 HEAD 的完整差异。
- `windows-action-layer-m1-fcf538f.bundle`：包含两笔提交的增量 bundle，需要仓库已有 `fcf538f`。
- `python-platform-tests.log`：Python 平台测试原始输出。
- `node-tests.log`：Node 全量测试原始输出。
- `COMMITS.txt`、`diffstat.txt`：提交与变更统计。
- `SHA256SUMS`：除自身外全部交付文件的 SHA-256。

复制到共享目录后，可在该目录执行：

```bash
sha256sum -c SHA256SUMS
```

## 3. 补丁与 bundle 校验值

```text
6ddc502a2dba62b3761af3897be00a25fc0128c03ea5f25b9320173a2a458c23  0001-feat-platform-harden-Windows-action-layer.patch
a54b83f1909fa5d13b21c290694f6f86efef984e3f9fe3bc629d4b0e6536b7f3  0002-fix-platform-verify-Win32-ABI-and-pre-injection-stat.patch
51de548c1d79ef560f1117ee89f3ff6479e55734a3741a4fafebb1224b961584  windows-action-layer-m1-full.diff
90890403ecdfd751ce016971a9454435c698bc1975b601f2847b6d4f358f97c1  windows-action-layer-m1-fcf538f.bundle
```

两笔 format-patch 已在干净的 `fcf538f` worktree 中依次通过 `git am`。最终 bundle 的 `git bundle verify` 通过，`list-heads` 指向 `cd16b61`。

## 4. 已实现范围

- 坐标点击强制携带 `contextFingerprint`，并命中可交互控件；密码/PIN/验证码、空白、容器、窗口外、目标不一致及其他顶层窗口遮挡均拒绝。
- 点击和键入前复核 hwnd、PID、前台窗口、最小化状态、窗口矩形、DPI、显示器和虚拟桌面拓扑。
- 执行前重新采集上下文、比较指纹并重新运行完整策略；实际执行使用重新归一化后的动作。
- Unicode 文本通过标准库 `ctypes` 调用 `SendInput KEYEVENTF_UNICODE`，覆盖非 BMP 代理对，不经过剪贴板。
- 快捷键采用单段白名单；Win、Alt+Tab、Alt+F4、Ctrl+Alt+Del、Ctrl+Shift+Esc、多段序列及未知键在注入前拒绝。
- 提交/Enter 保持既有强确认、动作摘要和指纹绑定。
- 顶层窗口与前台信息只读枚举；新增 `screen.windows` JSON-RPC 和 MCP `screen_windows`，不提供抢焦点、恢复、移动或置顶等写动作。
- 新增稳定错误码，包括 `PASSWORD_TARGET`、`BLIND_CLICK`、`CLICK_OUTSIDE_WINDOW`、`CONTEXT_FINGERPRINT_REQUIRED`、`DPI_UNAVAILABLE`、`SUBMIT_APP_NOT_ALLOWED` 等；Node 审计同时保存 `errorCode` 与 `policy.*` 原因。
- `SendInput` 部分接受或按键释放失败时标记 `possiblyPerformed=true`，不声称零副作用或动作成功。
- 无新增第三方运行时依赖，不要求管理员权限；未尝试绕过 UIPI 或安全桌面。

## 5. 实测结果

本次随包日志由最终 bundle 恢复到 `cd16b61` 后，在 Linux 环境重新执行产生；复制和复跑均未修改补丁、完整 diff 或 bundle。

Python 平台测试：

```bash
cd platform
python3 -m compileall -q wordspirit_platform tests
python3 -m unittest discover -s tests -t .
```

结果：`Ran 238 tests`，`OK (skipped=1)`，即 237 通过、1 跳过。基线为 211 条，净增 27 条。

Node 全量测试：

```bash
cd node
npm test
```

结果：172 条测试，172 通过、0 失败、0 跳过。

其他检查：Python 编译、`git diff --check`、平台隔离扫描、x64 ctypes 结构尺寸/偏移测试、补丁序列干净基线应用均通过。

## 6. 未验证项与边界

以下没有真实 Windows 10/11 机器实测证据，证据等级仅为“代码级 + Linux mock/ABI 单测”：

- `ctypes.WinDLL` 加载与真实 `SendInput` 投递。
- UIA 控件树、自定义密码/PIN/验证码识别和 ValuePattern 行为。
- Per-Monitor V2、混合 DPI、多显示器负坐标、分辨率及显示器拓扑变化。
- UIPI、高权限窗口、安全桌面、杀软、输入法、远程桌面和真机前台焦点限制。
- Chrome、Electron、WinUI 等多进程应用的真实 UIA 与窗口归属行为。
- 窗口聚焦/切换写动作；本轮按只读范围未实现。
- 绕过 Node/M1 门面、直接嵌入 Python 执行器时的独立审计落盘；当前审计链由 Node/M1 门面记录。

真机验收至少应覆盖记事本、浏览器、Electron 应用、混合 DPI 多显示器和自定义 PIN 控件，验证点击落点、Unicode、前台漂移、密码拒绝及部分注入告警。
