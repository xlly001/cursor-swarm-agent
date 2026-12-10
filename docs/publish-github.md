# 上线到 GitHub 与 Gitee

分发渠道只有一条：**Release 里的 tarball**。没有 npm，也就没有插件市场上架这回事。
按顺序做，每一步都能单独验证。

---

## 1. 仓库推到两端

GitHub 与 Gitee 各建一个空仓库（不要勾选自动生成 README），然后：

```bash
cd /path/to/cursor-swarm-agent

git remote add origin https://github.com/xlly001/cursor-swarm-agent.git
git remote add gitee  https://gitee.com/xllyxx/cursor-swarm-publish.git

git branch -M main
git push -u origin main
git push -u gitee main
```

两端补三样（直接影响"别人愿不愿意点进来"）：

- **Description**：`Let an AI agent type, restyle and restructure a real page through animated swarm cursors.`
- **Topics**（GitHub）：`mcp`、`ai-agent`、`vite-plugin`、`cursor-animation`、`dom-animation`、`playwright-alternative`
- **License**：仓库里已有 MIT，确认平台侧识别成 MIT。

> `dist/` 在 `.gitignore` 里，这是对的：它是构建产物，由 `npm run build:pkg` 生成、随 tarball 分发。
> 仓库里只放源码，避免每次构建都产生巨大 diff。

Gitee 侧有一道额外的坎：**推送会被 hook 拒掉**，报

```
Push will publish a hidden email, make email public or abandon related commits
```

因为账号设了邮箱保密，而提交作者邮箱是真实邮箱。两种解法，选一种：

```bash
# 解法一（推荐）：用 Gitee 给每个账号自动生成的匿名地址，只改这个仓库
git config user.email "xllyxx@user.noreply.gitee.com"
git commit --amend --reset-author --no-edit
git push gitee main

# 解法二：把仓库跟着改成全局匿名（影响所有仓库，谨慎）
git config --global user.email "xllyxx@user.noreply.gitee.com"
```

改完之后这个仓库的提交都用匿名地址，GitHub 那一栏显示的也是它，不会暴露真实邮箱。

---

## 2. 发版：打 tag，CI 出 tarball

`.github/workflows/release.yml` 做四件事：类型检查 → 构建 `dist/` → 跑打包冒烟 →
`npm pack` 出 tarball → 建 GitHub Release 并挂上附件。

```bash
git tag v0.1.0
git push origin v0.1.0
git push gitee v0.1.0
```

**Gitee 打标签要用轻量标签**，别用 `git tag -a`：annotated tag 会带 tagger 邮箱，Gitee 的
隐藏邮箱 hook 同样会拒掉（`Push will publish a hidden email`）。所以：

```bash
git tag v0.1.0            # 轻量，无 tagger，能过 hook
git push gitee v0.1.0
```

Gitee 不跑 GitHub Actions，也没有能用的 CI 构建，所以它的定位是**源码镜像**：用户 clone
下来 `npm ci && npm run build:pkg` 一样能跑。要在 Gitee 上下载装好的 tarball，得进
「发行版 → 新建发行版」手工把 GitHub Release 里那个 `.tgz` 拖进附件区（也可以给一个
私人令牌，用 `POST /repos/{owner}/{repo}/releases` 带 `attach_files` 自动建）。

验证 tarball 是真的能装（干净目录，别在你自己的项目里试）：

```bash
npm i -g ./cursor-swarm-agent-0.1.0.tgz
cursor-swarm serve          # 打印 Page 地址
cursor-swarm doctor         # service ok / page 连上
```

> ⚠️ **tag 名要和 `package.json` 的 `version` 一致**。`npm pack` 的输出文件名取自
> `package.json`，不是 tag；两者不一致时 Release 里会出现 `v0.2.0` 配 `0.1.0.tgz` 的乌龙。

---

## 3. 为什么不发 npm，也不上 DSH 市场

npm 在 2023 年底之后要求**发布会话必须通过 2FA**（TOTP / passkey / 安全密钥）。本账号没有
可用的第二因子，也不支持扫码设备，所以发布一律返回：

```
E403 403 Forbidden - Two-factor authentication or granular access token with
bypass 2fa enabled is required to publish packages.
```

`bypass_2fa` 的 granular token 曾经能绕过，但 npm 正在逐步收紧（2027 年 1 月彻底关闭），
而且这个账号的 token scope 也配错了（`scopes[].name` 为 `null`），实测发不出去。

**Trusted publishing（OIDC）** 也救不了首次发布：它只能配在**已经存在**的包上。

DSH 插件市场依赖 npm 包存在 —— 插件就是 npm 包，`dsh plugin add` 只是转发给 pnpm 去装。
包发不出去，市场上架就没有意义，所以这条线整个放弃，源码留在 `packages/dsh-cursor-swarm`
里作为将来可用的存档。

tarball 分发能覆盖 npm 的全部实际用法：

| npm 时代 | 现在 |
| --- | --- |
| `npx -y cursor-swarm-agent serve` | `npm i -g ./cursor-swarm-agent-0.1.0.tgz` 后 `cursor-swarm serve` |
| `npm i -D cursor-swarm-agent`（Vite 插件） | `npm i -D ./cursor-swarm-agent-0.1.0.tgz` |
| `dsh plugin add dsh-cursor-swarm` | 不支持，改用 MCP |

代价是"一条命令装好"变成了"先下个文件"，换来的是不依赖任何 registry 和账号状态。

---

## 4. 一张检查表

```
[ ] GitHub 仓库公开，Description 与 Topics 已填
[ ] Gitee 仓库公开，Description 已填
[ ] 两端 main 指向同一个 commit（git ls-remote origin main / gitee main 对比）
[ ] 仓库里没有 test/artifacts、docs/community、demo 帧图之类的东西
[ ] tag v0.1.0 存在，且等于 package.json 的 version
[ ] GitHub Release 有 cursor-swarm-agent-0.1.0.tgz 附件
[ ] Gitee Release 手工挂了同一个 tarball
[ ] 干净目录里 npm i -g <tgz> && cursor-swarm doctor 通过
[ ] README 的「给其他人用」一节与实际安装方式一致（不能出现 npx 包名）
[ ] README 有 doctor 排查一节
```
