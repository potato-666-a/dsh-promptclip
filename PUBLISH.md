# 发布到 DSH 插件平台

DSH 的「平台」是一个**插件索引**：一个 JSON 文件，列出可安装的组合包（bundle）及其标题、图标、作者和版本。
用户打开 `插件 → 实验性插件 → 自定义插件索引` 后，`发现` 标签页里可以添加索引源 URL，浏览并安装。
DSH 不内置任何索引源，索引由发布者自己放在任意静态主机上（GitHub Pages、对象存储、GitLab Pages 都行）。

所以发布 = **把包发到 npm（或公开 Git 仓库）** + **发一份索引 JSON 到静态主机**。

---

## 账号与仓库信息（已填好）

| 项 | 值 |
|---|---|
| GitHub 账号（`author.name`、`LICENSE` 版权行） | `potato-666-a` |
| 仓库 | `https://github.com/potato-666-a/dsh-promptclip` |
| `homepage` / `repository` / `bugs` | 已指向上面的仓库 |

以后换账号时改 `package.json` 的这几处和 `LICENSE`，再重跑一次索引生成（第 4 步），索引里的 `author` / `homepage` / `repository` 就会同步。

> 发布前还要把 `docs/COMPATIBILITY.zh.md` / `docs/COMPATIBILITY.md` 的“版本支持矩阵”“为 DSH x 做的适配”更新到当前包实际支持的 DSH 版本——它是升级和兼容问题的唯一权威说明。

---

## 1. 本地校验

```powershell
cd D:\Desktop\dsh-promptclip
npm.cmd run check                    # 唯一闸门：bundle 有效性 + 源码卫生 + 打包约束 + 361 项单测
npm.cmd pack --dry-run               # 看真实发布内容（当前 28 个文件，约 217 kB / 解包约 731 kB）
```

`npm run check` 必须全绿才继续。它等于：
`client.js` 编译通过且与 `src/` 完全一致 → 源码无乱码/模板字面量不配对 → `peerDependencies`/空 `dependencies`/
`dsh.bundle.patch`/`dsh.client`/`files` 覆盖齐 → 全部单测。`prepack` 也调它，所以 `npm publish` 本身会在包不合格时拒发。

> **为什么这么严**：用 `link:` 装的 profile 会让运行中的 DSH 直接把这个仓库里的 `client.js` 发到渲染进程，
> 且每次改动就重载一次。一个语法错误的 bundle 等于"插件在活的渲染进程里反复加载失败"，
> 上一次就是这样把 DSH 拖崩的。所以 `build-client.mjs` 先编译、再写暂存文件、读回比对，最后才原子替换；
> 任何一步失败都保留上一个可用 bundle。

`npm pack --dry-run` 的清单必须包含：`index.js`、`client.js`、`cordis.patch.yml`、`locale/*.json`、
`docs/`（含 `DETAIL.md`、`DETAIL.zh.md`、`COMPATIBILITY.md`、`COMPATIBILITY.zh.md`、`preview.svg`）、`icon.svg`、`src/`、`README.md`、
`LICENSE`、`CHANGELOG.md`。多一个 `test/`、`scripts/`、`market/` 都不该出现（`files` 是白名单）。

## 2. 建仓库并推送

```powershell
git init
git add .
git commit -m "dsh-promptclip 0.1.0"
gh repo create potato-666-a/dsh-promptclip --public --source . --push
```

## 3. 发布到 npm（可选；0.1.0 目前没发）

> 0.1.0 的索引用的是 **Git 来源**（公开仓库 + 索引里的 commit），不需要 npm 账号也能在「发现」里安装。只有想改成 npm 来源时才做这一节。

平台对 npm 来源的硬要求：**公开包、未弃用、`package.json` 声明了 `dsh.bundle`**。
本项目三条都满足（`dsh.bundle.patch` 已声明，`private` 已移除）。

```powershell
npm login
npm.cmd publish --access public
npm.cmd view dsh-promptclip version engines.dsh keywords
```

发布后确认：`version` = `0.1.0`，`engines.dsh` = `^0.2.2-rc.5 || ^0.3.0-rc.4`，`keywords` 含 `dsh-plugin`。

> 版本号一旦发布不能覆盖。以后每次发版：先改 `package.json` 的 `version` 和 `CHANGELOG.md`，
> 再 `npm.cmd publish`，并且**索引里要新增一个 `versions` 条目**（索引是版本列表，不是跟随 latest）。

## 4. 生成索引

```powershell
node scripts\make-index.mjs
```

默认生成 **Git 来源**：`source: { type: "git", url: <repository.url>, commit: <HEAD> }`，发布时间戳取该提交的时间。把索引改写本身会产生一个新提交，所以想固定指向发布提交（或 tag）时显式传 `INDEX_COMMIT`：

```powershell
$env:INDEX_COMMIT = (git rev-parse v0.1.0^{commit})   # 或 (git rev-parse HEAD)
node scripts\make-index.mjs
```

已经发到 npm、要改用 npm 来源（`source: { "type": "npm" }`）时：

```powershell
$env:INDEX_SOURCE = "npm"
$env:PUBLISH_TIMESTAMP = [int][double]::Parse((Get-Date -UFormat %s))
node scripts\make-index.mjs
```

`PUBLISH_TIMESTAMP` 也可以在任何模式下覆盖时间戳（Unix 秒）。

产出：

```
market/
  index.json                     ← 索引本体（format 1）
  icons/dsh-promptclip.svg       ← 图标，与索引同目录发布，相对路径即可
```

索引里每一项的校验规则（DSH 会拒收整份索引并给出字段路径）：

- `format` 必须是 `1`；`plugins[].name` 唯一；`versions[]` 至少一条。
- 本地化文本（`title` / `description`）是字符串或 `{ "en": ..., "zh": ... }`，**对象必须含 `en`**。
- `versions[].version` 必须是精确 SemVer，`publishTimestamp` 必须是 **Unix 秒**（不是毫秒）。
- `versions[].source`：`{ "type": "npm" }` 或 `{ "type": "git", "url": <https>, "commit": <40 位 sha>, "path"?: ... }`。
- `versions[].engines.dsh` 要与包自身的 `engines.dsh` 一致。
- `icon` 是相对路径 / `https:` URL / 内联 `data:`（≤ 32 KiB）。

## 5. 把 `market/` 托管出去

任选其一：

- **GitHub Pages**：仓库 Settings → Pages → Source 选 `Deploy from a branch`，分支 `main`，目录选 `/ (root)`
  （分支部署只允许根目录或 `/docs`，不能直接选 `/market`；本项目的 `docs/` 已被详情文档占用）。
  索引地址是 `https://potato-666-a.github.io/dsh-promptclip/market/index.json`。
  也可以用 Actions 把 `market/` 作为 Pages 产物上传，那样地址可以不带 `/market`。
- **对象存储 / 任意静态主机**：把 `market/` 整个目录上传，保证 `index.json` 与 `icons/` 同级。

要求：UTF-8、`2xx` 且不重定向、默认不超过 128 MiB；**用 https**（http 索引谁都能改，包括其中的安装来源）。

## 6. 在 DSH 里添加索引源

1. `插件` → `实验性插件` → 打开 `自定义插件索引`（关闭它会把「发现」和 `plugin_market` 工具一起移除）。
2. `插件` → `发现` → `添加索引源` → 粘贴第 5 步的 `index.json` URL。
3. 搜索 `promptclip`，卡片应显示标题「指令剪贴板」、图标、作者、版本 `0.1.0`。
4. 点 `安装` → 确认框里来源应为 `Git 仓库 potato-666-a/dsh-promptclip @ 97171e7…`（Git 来源时；以后改为 npm 来源会显示 `npm · dsh-promptclip@0.1.0`）。
5. `管理索引源…` 里该源不应有报错；有报错时会显示原因和违规值的 JSON 路径。

## 7. 发布后自查

- [ ] 索引里的 `source`：Git 来源时是 `type: "git"`、`url`、40 位 `commit`；npm 来源时 `npm view dsh-promptclip` 可见且 `dsh.bundle` 存在
- [ ] 索引里的 `engines.dsh` 与本机 DSH 版本匹配（当前为 `^0.2.2-rc.5 || ^0.3.0-rc.4`，已实测 0.3.0-rc.4）
- [ ] 索引 URL 在浏览器直接打开是合法 JSON，`icons/dsh-promptclip.svg` 能取到
- [ ] 「发现」里搜索得到，卡片标题/图标/描述正确（中英各看一次）
- [ ] 安装后插件列表出现该行的图标与标题，详情页显示 `preview.svg`，中英各一次，无「回退到 README」诊断
- [ ] 从索引装回后（不再用 `link:`）功能与本地一致

---

## 备选：走 dsh-pack 整合包

本机装的 `@dsh-packforge/dsh-pack-plugin` 提供另一条发布通道：把**整合包**（`.dspack`，含 profile 覆盖）发到 GitHub，
仓库打 `dsh-pack` 话题并发正式 Release（资产 = 一个 `.dspack` + 一个 `.sha256` 侧车），由 `dsh-pack-market` 采集。

两者区别：

| | 插件索引（本文主路径） | dsh-pack 整合包 |
|---|---|---|
| 发布物 | npm 包 + 一份索引 JSON | `.dspack` 归档 + GitHub Release |
| 载体识别 | 索引源 URL | 仓库话题 `dsh-pack` |
| 适合 | 单个插件，用户自己组合 | 一整套 profile 配置（插件 + 设置 + 覆盖） |

本插件是单插件，走主路径更合适；如果以后想连同一套 profile 配置一起分发，再走 dsh-pack。
