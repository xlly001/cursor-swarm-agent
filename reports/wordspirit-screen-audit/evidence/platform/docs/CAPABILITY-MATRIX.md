# 平台能力矩阵

> 生成命令：`python3 -m wordspirit_platform matrix --markdown`
> 单一事实源：`wordspirit_platform/capabilities.py`（本文件表格与其保持一致，改代码后请重新生成本节）
> 旧 `python3 -m skydive_platform` 入口仍兼容；旧包名与新包名共享同一实现。

## 证据等级

| 等级 | 含义 | 当前覆盖 |
| --- | --- | --- |
| 实测 | 本机跑过并留下可复现命令与输出 | Linux X11 + xdotool + xev（DISPLAY=:99） |
| 代码级 | 实现与静态单测完成，但**未在目标系统运行** | Windows UIA / macOS Accessibility 全部能力 |
| 未实测 | 只有设计或明确不支持 | Linux Wayland 注入、macOS ScreenCaptureKit |

`支持 / 代码级` 不等于已验证。对外材料只能写「Windows/macOS 已实现，未实机验证」。

## 矩阵

| 能力 | Windows 10/11 | macOS | Linux X11 | Linux Wayland |
| --- | --- | --- | --- | --- |
| 当前应用与窗口标题 (`screen.app_window`) | 支持 / 代码级 | 支持 / 代码级 | 支持 / 实测 | 降级 / 未实测 |
| 焦点元素 (`screen.focus`) | 支持 / 代码级 | 支持 / 代码级 | 降级 / 实测 | 降级 / 未实测 |
| 密码框标记与值脱敏 (`screen.password_flag`) | 支持 / 代码级 | 支持 / 代码级 | 支持 / 代码级 | 降级 / 未实测 |
| 控件子树 (`screen.subtree`) | 支持 / 代码级 | 降级 / 代码级 | 降级 / 实测 | 降级 / 未实测 |
| 可见文本（结构化） (`screen.visible_text`) | 降级 / 代码级 | 降级 / 代码级 | 降级 / 实测 | 降级 / 未实测 |
| 截屏 / ScreenCaptureKit (`screen.screenshot`) | 不支持 / 代码级 | 不支持 / 未实测 | 不支持 / 代码级 | 不支持 / 代码级 |
| 输入文本 (`action.type_text`) | 支持 / 代码级 | 支持 / 代码级 | 支持 / 实测 | 不支持 / 未实测 |
| Unicode / 长文本 (`action.unicode_text`) | 支持 / 代码级 | 支持 / 代码级 | 支持 / 代码级 | 不支持 / 未实测 |
| 快捷键 (`action.hotkey`) | 支持 / 代码级 | 支持 / 代码级 | 支持 / 实测 | 不支持 / 未实测 |
| 点击控件 (`action.click`) | 支持 / 代码级 | 降级 / 代码级 | 支持 / 实测 | 不支持 / 未实测 |
| 提交（回车） (`action.submit`) | 支持 / 代码级 | 支持 / 代码级 | 支持 / 实测 | 不支持 / 未实测 |
| 执行后校验 (`action.post_verify`) | 支持 / 代码级 | 支持 / 代码级 | 降级 / 实测 | 降级 / 未实测 |
| 剪贴板还原 (`action.clipboard_restore`) | 支持 / 代码级 | 支持 / 代码级 | 支持 / 代码级 | 不支持 / 未实测 |
| 系统辅助功能授权 (`permission.accessibility`) | 支持 / 代码级 | 降级 / 代码级 | 支持 / 实测 | 支持 / 未实测 |
| 屏幕录制授权 (`permission.screen_recording`) | 不支持 / 代码级 | 不支持 / 未实测 | 不支持 / 代码级 | 不支持 / 代码级 |

## 每项的落地方式

### 当前应用与窗口标题 (`screen.app_window`)
- Windows 10/11：UIA + Get-Process
- macOS：System Events frontmost process
- Linux X11：xdotool getactivewindow / xprop WM_CLASS
- Linux Wayland：仅 AT-SPI 可能可用，未验证

### 焦点元素 (`screen.focus`)
- Windows 10/11：AutomationElement.FocusedElement
- macOS：AXFocusedUIElement
- Linux X11：需 AT-SPI；缺失时 focused=null 且 degraded
- Linux Wayland：需 AT-SPI

### 密码框标记与值脱敏 (`screen.password_flag`)
- Windows 10/11：UIA IsPassword，密码框 value 恒为空
- macOS：AXSecureTextField 判定，value 不读取
- Linux X11：AT-SPI password text 角色，value 恒为空
- Linux Wayland：依赖 AT-SPI

### 控件子树 (`screen.subtree`)
- Windows 10/11：RawViewWalker，按 max_nodes/max_depth 裁剪
- macOS：只取窗口一层子元素（AppleScript 深递归不可控）
- Linux X11：AT-SPI BFS，受节点上限裁剪
- Linux Wayland：依赖 AT-SPI

### 可见文本（结构化） (`screen.visible_text`)
- Windows 10/11：控件名 + ValuePattern 文本，无 OCR
- macOS：窗口标题 + 一层子元素描述，无 OCR
- Linux X11：AT-SPI Text 接口，无 OCR
- Linux Wayland：依赖 AT-SPI

### 截屏 / ScreenCaptureKit (`screen.screenshot`)
- Windows 10/11：本层不截屏（隐私取向）
- macOS：ScreenCaptureKit 未接入，需 PyObjC 与屏幕录制授权
- Linux X11：本层不截屏
- Linux Wayland：本层不截屏

### 输入文本 (`action.type_text`)
- Windows 10/11：剪贴板 + SendKeys ^v（-STA）或 SendKeys 逐字
- macOS：pbcopy + cmd+v 或 keystroke（argv 传参）
- Linux X11：xdotool type；粘贴走 xclip + ctrl+v
- Linux Wayland：xdotool 无法注入 Wayland 原生窗口

### Unicode / 长文本 (`action.unicode_text`)
- Windows 10/11：UTF-8 Base64 进脚本，不经命令行
- macOS：pbcopy 管道写入
- Linux X11：xclip 粘贴；逐字模式受 keysym 限制
- Linux Wayland：同上

### 快捷键 (`action.hotkey`)
- Windows 10/11：SendKeys 修饰符 ^ % +
- macOS：System Events keystroke/key code + using
- Linux X11：xdotool key（参数校验后 argv 直传）
- Linux Wayland：同上

### 点击控件 (`action.click`)
- Windows 10/11：UIA InvokePattern；无 pattern 则失败
- macOS：cliclick 或 System Events click at
- Linux X11：按控件矩形中心 mousemove + click 1
- Linux Wayland：同上

### 提交（回车） (`action.submit`)
- Windows 10/11：SendKeys {ENTER}，仅强确认后执行
- macOS：key code 36，仅强确认后执行
- Linux X11：xdotool key Return，仅强确认后执行
- Linux Wayland：同上

### 执行后校验 (`action.post_verify`)
- Windows 10/11：重读 ValuePattern 比对
- macOS：重读 AXValue 比对
- Linux X11：无 AT-SPI 时只能做窗口/焦点一致性校验
- Linux Wayland：依赖 AT-SPI

### 剪贴板还原 (`action.clipboard_restore`)
- Windows 10/11：同进程内保存/还原
- macOS：pbpaste/pbcopy
- Linux X11：xclip 读写，还原失败会写入 notes
- Linux Wayland：xclip 仅 XWayland

### 系统辅助功能授权 (`permission.accessibility`)
- Windows 10/11：无需单独授权（受 UIPI/杀软影响）
- macOS：必须授予辅助功能；未授权报 PERMISSION_DENIED
- Linux X11：无需授权；AT-SPI 需 a11y 总线
- Linux Wayland：同 X11

### 屏幕录制授权 (`permission.screen_recording`)
- Windows 10/11：不截屏，无需该权限
- macOS：ScreenCaptureKit 未接入
- Linux X11：不截屏
- Linux Wayland：不截屏

## 运行时探测示例（本机）

```json
{
  "platform": "linux",
  "backend": "x11-xdotool",
  "available": true,
  "level": "degraded",
  "degraded": ["atspi-unavailable"],
  "details": {
    "display": ":99",
    "sessionType": "unknown",
    "xdotool": "xdotool",
    "atspi": false,
    "atspiReason": "pyatspi import failed: No module named 'pyatspi'"
  }
}
```

降级的含义：应用/窗口/光标/窗口矩形可用；焦点、子树、控件值不可用，
因此打字后的后置校验为 `unavailable`，结果状态是 `executed_unverified`，
由外部观测（demo 的 xev 事件流）补证，而不是把结果写成 `succeeded`。
