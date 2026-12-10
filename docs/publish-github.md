# 上线到 GitHub、npm 和 DSH 插件市场

按顺序做，每一步都能单独验证，不用等全部做完才看到结果。

---

## 1. 仓库推到 GitHub

仓库现在还没有 remote（`git remote -v` 是空的）。先在 GitHub 建一个空仓库
（建议名字就用包名 `cursor-swarm-agent`，不要勾选自动生成 README），然后：

```bash
cd D:/Desktop/cursor-swarm-agent

git remote add origin https://github.com/xlly001/cursor-swarm-agent.git
git add -A
git commit -m "feat: publishable package, playground page and DSH plugin"
git branch -M main
git push -u origin main
```

仓库设置里补三样（这三样直接影响"别人愿不愿意装"）：

- **Description**：`Let an AI agent type, restyle and restructure a real page through animated swarm cursors.`
- **Topics**：`dsh-plugin`、`deepseek-harness`、`mcp`、`ai-agent`、`vite-plugin`、`cursor-animation`
  —— `dsh-plugin` 是各插件市场自动发现的关键词，别漏。
- **License**：已经有 MIT，确认 GitHub 侧识别成 MIT。

> `dist/` 在 `.gitignore` 里，这是对的：它是构建产物，由 `npm run build:pkg` 生成、
> 由 npm 包分发。仓库里不放，避免每次构建都产生巨大 diff。

---

## 2. 发 npm（两个包，顺序不能反）

先确认包名还是空的（现在确实是空的）：

```bash
npm view cursor-swarm-agent name    # 404 = 可用
npm view dsh-cursor-swarm name      # 404 = 可用
```

首次发布手动来一遍，比等 CI 更容易定位问题：

```bash
npm login

# 1) 核心包：服务 / CLI / MCP / Vite 插件 / overlay
npm run build:pkg
npm publish --access public

# 2) DSH 插件（依赖核心包，所以后发）
cd packages/dsh-cursor-swarm
npm publish --access public
cd ../..
```

验证：

```bash
npx -y cursor-swarm-agent@latest doctor
npm view dsh-cursor-swarm version
```

npm 现在强制 2FA 才能发布，`npm login` 拿到的登录态**不能直接发**，会报：

```
E403 403 Forbidden - Two-factor authentication or granular access token with
bypass 2fa enabled is required to publish packages.
```

所以首次发布要带上验证器里的六位码：

```bash
npm publish --access public --otp=123456
```

之后走 CI 自动发布，用 **trusted publishing（OIDC）**，不再需要任何 token：
在 npmjs.com 上给两个包各配一次 *Settings → Trusted Publishing*
（repository `xlly001/cursor-swarm-agent`，workflow `release.yml`），然后

```bash
git tag v0.1.1 && git push origin v0.1.1
```

`.github/workflows/release.yml` 会跑类型检查、构建、两套冒烟测试、发两个包、
再切一个 GitHub Release。注意：trusted publishing 只能在**已存在**的包上配置，
所以首次必须手动发；也正因如此，那个 `NPM_TOKEN` 里的 Automation token 路线
（npm 正在逐步限制它绕过 2FA 的发布权限）已经删掉了。

> **包名被占用的备选**：换成 scope，例如 `@xlly/cursor-swarm-agent`。这时要同步改三处：
> `package.json` 的 `name`、`bin/cursor-swarm.mjs` 里的 `PKG_NAME`、以及
> `docs/install.md` 里所有 `npx -y` 命令。

---

## 3. 上架 DSH 插件市场

DSH 的"市场"不是一个，而是**官方索引机制 + 几个第三方目录**。官方那套的规则是：
插件就是 npm 包，市场是一个 `index.json`；用户在「插件 → 发现 → 添加索引源」里
贴一个索引地址，就能搜到、装到。所以你要做的不是"申请审核"，而是
**让一个公开仓库 + 一个 npm 包 + 有效的索引条目同时存在**。

### 3.1 前置条件（缺一样都会被退回）

- [x] 公开 Git 仓库，MIT
- [x] 包已发布到 npm，且 `package.json` 里有 `dsh-plugin` 关键词
- [x] 仓库 Topics 带 `dsh-plugin`
- [x] 一个固定 tag（`v0.1.0`），提交时给的是这个 commit，不是 `main`
- [x] README 里写清：装什么、碰什么权限、支持哪个 DSH 版本、怎么卸载

### 3.2 提交入口

| 目录 | 怎么提交 | 备注 |
| --- | --- | --- |
| dsh.so | 打开 `/submit/` 粘仓库地址，跑它自带的检查器；或加 topic `dsh-plugin` 等自动发现 | 有静态扫描 + 沙盒安装实测，号称"跑通才收录" |
| dshopen.org | 按站点说明提 GitHub 收录申请，提供公开源码、npm 包、LICENSE | 索引地址 `https://dshopen.org/index.json`，6 小时重建一次 |
| dsh.pub | 向它的收录仓库提一个短 PR | 会校验"组合包契约"，通过后自动合入 |
| DSH 内置市场 | 用户「插件 → 发现 → 添加索引源」贴 `index.json` | 不需要你提交，索引被收录就自动可用 |
| GitHub | topic `dsh-plugin` + Release | 多数第三方目录靠 topic 自动扫 |

索引条目的字段格式各站不同，**以你提交时对方页面给出的 schema 为准**，不要凭猜写。
下面这一段是你可以直接粘进任何表单的素材：

```
包名        dsh-cursor-swarm
仓库        https://github.com/xlly001/cursor-swarm-agent
固定提交    v0.1.0
许可证      MIT
DSH 版本    >= 0.2.0（Developer Preview，随 DSH 内核 rc 迭代）
Node        ^22.19 || >=24

英文简介
Give the agent a page it can actually edit in front of the user: animated
swarm cursors type text character by character, tween CSS properties, and
insert/move/delete nodes with FLIP reflow. Ships a self-hosted playground
page, so no build setup is needed to see it work.

中文简介
让 agent 在真实页面上"亲手"改：虚拟光标逐字打字、补间 CSS、增删挪动节点并做
FLIP 补位。自带 playground 页面，装上就能看到效果，不需要改造你的项目。

权限声明
- 进程：启动并管理一个本地 node 子进程（cursor-swarm 服务），插件卸载时关闭
- 网络：只监听 127.0.0.1，只与本机浏览器建立 WebSocket；不访问外网
- 文件：只读自身包内的 dist/ 与 static/，不读写用户项目文件
- 凭据：不使用、不存储任何密钥

卸载
dsh plugin --profile web remove dsh-cursor-swarm
# 同时删掉 cordis.patch.yml 里那条 insert / id: cursor-swarm
```

### 3.3 收录之后

- 在 README 顶部挂徽章（各目录都会给一段 badge 代码，收录后替换进来）。
- 版本号遵循语义化：DSH 内核还在 rc，**每个 minor 版本都可能破坏兼容**，
  README 里那句"支持哪个 DSH 版本"要跟着改，否则装的人会踩到不兼容。

---

## 4. 一张检查表

```
[ ] GitHub 仓库公开，Topics 含 dsh-plugin
[ ] npm: cursor-swarm-agent 已发布
[ ] npm: dsh-cursor-swarm 已发布
[ ] tag v0.1.0 存在，且指向发布时那次提交
[ ] npx -y cursor-swarm-agent serve 在干净机器上能起页面
[ ] dsh plugin --profile web add dsh-cursor-swarm 能装上（这一步只装不挂）
[ ] cordis.patch.yml 里加了 insert 条目，dsh --profile web --dump-config 能看到 cursor-swarm
[ ] 提交素材（简介 / 权限 / 兼容范围 / 卸载方式）已填进表单
[ ] README 有 doctor 排查一节
```
