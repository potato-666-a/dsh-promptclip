# DSH 兼容性与升级指南

> 适用对象：以后升级 DSH、把插件分享给别人、或发布到 GitHub / npm 之前。
> 核对基准：**2026-12-21，DSH 0.3.0-rc.4（Windows 桌面版，本机实测）**；插件基线为 0.2.2-rc.5。
> 英文版：[COMPATIBILITY.md](COMPATIBILITY.md)。

## 一句话结论

**本插件不修改 DSH 的配置、设置、其它插件或宿主代码，也不调用任何私有接口。** 它只按 DSH 官方的 bundle 机制“挂上自己”：在 `cordis.patch.yml` 里插入自己的一行、在 `dsh.client` 里声明自己的客户端模块，然后通过公开的 slot / 服务契约工作。数据全部在浏览器里（`localStorage` + `IndexedDB`），不写 profile，不写 DSH 设置，不改 `cordis.patch.yml`，不 monkeypatch，不发网络请求。

以后升级 DSH，绝大多数情况只需要：**确认版本 → 放宽 `engines.dsh` → 跑构建和测试 → 用插件管理器重新启用 → 手测一遍关键路径**。如果新版本改了下面“宿主契约清单”里的某项，改动集中在 `src/client/host-queue.js`、`send-driver.js`、`ui.js`、`index.js` 四处适配层，通常不用动状态机、存储和测试架构。

---

## 插件在 DSH 侧到底写了什么？

| 位置 | 插件有没有动 | 说明 |
| --- | --- | --- |
| DSH 程序本体 / `app.asar` / 安装目录 | **没有** | 不 import 宿主内部模块，不写 DSH 文件。 |
| 用户 profile 的 `cordis.patch.yml`、其它设置 | **没有** | 插件不修改、不追加、不覆盖。settings 命名空间后端已整段移除（见下文）。 |
| 其它插件的数据 / 服务 / 设置 | **没有** | 只读取自己的数据；不读写别人的命名空间。 |
| 网络、token、凭据、遥测 | **没有** | 无 `fetch` / XHR / WebSocket / `eval` / `new Function`；无遥测。 |
| 浏览器 `localStorage` / `IndexedDB`（DSH 文档源下） | **写入自己的 key / 自己的 DB** | 见“数据存在哪”。卸载 DSH 或卸载插件不会清掉它们；清站点数据即可清除。 |
| DSH Loader：`cordis.patch.yml` 插入自己一行 | **是（官方 bundle 机制）** | 文件只有 `- insert: - id: dsh-promptclip / name: dsh-promptclip`；Host 半边 `index.js` 的 `apply()` 为空，导入为空，无副作用。 |
| DSH 客户端模块表：`dsh.client` | **声明（官方 UI 插件机制）** | `{platform:'web', immediately:true, inject:['@deepseek-ai/dsh-client-locale','@deepseek-ai/dsh-client-ui-conversation']}`；`client.js` 自注册为 `dsh-promptclip` 模块，只从共享模块表取 `react` / `react-dom`。 |

> `cordis.patch.yml` + `dsh.bundle.patch` + `dsh.client` 是 DSH 安装第三方 UI 插件的标准方式（官方 `ui-plugin` 模板即如此），不是“改 DSH 配置”。本插件**不**要求用户往 profile 里加设置键，也**不**在 DSH 设置界面注册任何面板。

## 数据存在哪（升级 / 卸载会怎样）

| 数据 | 位置 | 说明 |
| --- | --- | --- |
| 批次、条目、顺序、状态、面板位置/大小、长粘贴偏好、图片（base64） | `localStorage`，key `dsh.promptclip.v1` | 同一 DSH 文档源（`dsh-app://app`）；按会话隔离；重启后恢复。 |
| 普通文件的字节 | `IndexedDB`，数据库 `dsh-promptclip`，对象存储 `files` | 文档只保存文件记录；没 IndexedDB 时退化为页面内存。 |

- **升级 DSH 不会涉及这份数据**：没有 DSH 设置迁移，没有 profile 字段变化。只要文档源（origin）不变，重启后照旧恢复。
- 换机器、换账号、清站点数据、换 origin（例如改用浏览器访问不同地址）不会带走数据；这是浏览器存储的固有边界。
- 卸载插件 / 删除 profile 中的行**不会**清掉浏览器数据；要清理请清 DSH 站点数据，或先删空暂存内容。

---

## 版本支持矩阵

| 项 | 值 |
| --- | --- |
| `engines.dsh`（DSH 真正校验的字段） | `^0.2.2-rc.5 \|\| ^0.3.0-rc.4` |
| `peerDependencies["@deepseek-ai/dsh"]`（与 `engines.dsh` 同范围；DSH 有 `engines.dsh` 时忽略 peer，但只读 peerDependencies 的工具也能看到新版本这一行） | `^0.2.2-rc.5 \|\| ^0.3.0-rc.4` |
| 已实测运行 | **0.3.0-rc.4**：`include:dsh-promptclip` 为 `active`；slot `conversation.input.overlay` 的占用者 `promptclip`（`order:20`）`active:true`；361 项单测通过（另有针对随包 `client.js` 的 46 项无头 Chrome 界面场景与 15 项拖拽场景，见下文）。 |
| 基线 | 0.2.2-rc.5（编写与测试时的版本）。 |
| 明确接受的范围 | `^0.2.2-rc.5`：0.2.2-rc.5 … 0.2.x；`^0.3.0-rc.4`：0.3.0-rc.4 … 0.3.x。 |
| 明确拒绝 | `0.4.0-*` 及以后（还没核对）；`0.3.0-alpha.*` / `0.3.0-rc.1`–`rc.3`（未验证，不要用 `^0.3.0` 去覆盖 rc.4，它不包含预发布版）。 |

> 为什么是两个区间：`^0.2.2-rc.5` 按 semver 不含 `0.3.0-rc.4`（次版本变了），所以必须显式写成 `^0.2.2-rc.5 || ^0.3.0-rc.4`。DSH 的判定是 `semver.satisfies(runtimeVersion, engines.dsh, { includePrerelease: true })`；只要写了 `engines.dsh`，它就不再拿 peer 范围做判断。**升级后想支持新版本，就照着新版本号再追加一段 `|| ^x.y.z[-pre]`，不要图省事写 `>=0.2.2`。**

---

## 为 DSH 0.3.0-rc.4 做的适配（2026-12-21）

对照了 v0.2.2-rc.5 → v0.3.0-rc.2 的全部 97 条升级指南，并逐项核对 0.3.0-rc.4 的运行时源码与产物；真正需要改的只有下面几项：

1. **版本闸门（必修）**：`package.json` 的 `engines.dsh` 从 `^0.2.2-rc.5` 放宽为 `^0.2.2-rc.5 || ^0.3.0-rc.4`。不改的话，DSH 0.3.0-rc.4 会把插件标成 `incompatible-version` 并跳过加载（本机升级后就是这个状态）。
2. **`InputState.phase` 新增 `'claimed'`**：0.3 输入框里出现斜杠命令 chip 时，阶段是 `claimed`（chip 可编辑、没有正在发送）。`send-driver.js` 之前只把 `plain` 当空闲，遇到 `claimed` 会空等 20 秒然后报 `timeout`。现在把 `plain` 和 `claimed` 都当“可接管”：批量发送会用 `setDraft` 替换整段草稿（连带移除 chip），定时发送（`onlyIfIdle`）仍因草稿非空而跳过，不会动用户正在拼的命令。长粘贴的“追加”兜底也加了判断：`claimed` 阶段失败时不调用 `setDraft`，避免把命令 chip 变回普通文本。
3. **DSH 队列里的图片块改成持久引用**：0.3 的队列消息不再是 `{type:'image', mediaType, data}`，而是 `{type:'image', attachment: ImageAttachmentRef}`（`attachmentId/mediaType/bytes/width/height/name?`）；文件块同理 `{type:'file', attachment: FileAttachmentRef}`。**出站**发送（`prompt` 的 `PromptContentPart`）没变，仍是内联图片 + 文件 `receiptId`。`host-queue.js` 现在两种队列形状都认：
   - 内联图片（旧队列）：照旧直接转成剪贴板图片记录；
   - 引用图片（0.3 队列）：先用 `attachment.bytes` 按 `4*ceil(bytes/3)` 估算 base64 长度、超过单图上限就直接标 `tooLarge`；搬回剪贴板时通过 **`sessions.binding(id).session.readAttachment(attachment)`** 读回 `Uint8Array`（返回值 `{ok, value:{attachment, data}}`），编码成 base64 后才写入剪贴板；**读取失败不会删队列行**；读回来后仍按单图 / 文档总量上限再校验一遍。
   - 文件块仍然不能“回到暂存队列”（DSH 只给引用/凭证，本插件不读普通文件字节），只能删除；这本来就是设计边界。
4. **移除从未生效过的 DSH 设置后端（去耦合）**：旧代码里有一条“如果宿主提供 `configForms` 的 `dsh-promptclip` 命名空间就优先用它”的分支。核对 0.3 源码后确认：DSH 只为声明了 `Config` schema 的条目创建设置命名空间，而本插件 Host 半边 `apply()` 为空、没有 schema，所以该命名空间**永远不会被提供**，分支是死代码（旧版也一样，只是多等 4 秒兜底）。现已删除 `createSettingsBackend`、`configForms` 注入、`SETTINGS_NAMESPACE` / `SETTINGS_GRACE_MS`，并从 `dsh.client.inject` 去掉 `@deepseek-ai/dsh-client-ui-settings`。**插件现在从头到尾不读也不写任何 DSH 设置命名空间。**
5. **样式 token 小修**：`--dsw-font-xs-13` 是 `font` 简写（`13px/20px …`），不能放进 `font-size`；两处改成 `var(--dsw-font-xs-13-font-size, 13px)`（带 fallback，旧版本也安全）。纯视觉修复。
6. **启动时孤儿文件清理的竞态**：存储恢复从“等 4 秒兜底”变成立即恢复后，孤儿文件清扫可能把用户刚选进草稿的文件当成孤儿删掉。现在在启动瞬间先快照已有文件 id，只清“启动前就存在且文档不再引用”的字节。
7. **React 19**：0.3 的共享模块表提供 React 19.3.1；插件只用 `createElement` / 常用 hooks / `useSyncExternalStore` / `createPortal` / 类错误边界，只 `require('react')`、`require('react-dom')`，**无需改代码**。

已核对**不受影响**的 0.2.3 / 0.3 变更（因此没有改代码）：`react-19-client-runtime`、`responsive-standard-props`、`theme-standard-prop`（插件不读 `useTheme` / `useMediaQuery`）、`list-item-roots` / `hoc-slot-children-outlet` / `factory-content-roots`（插件只用几何祖先探测与 `closest()`，没有 `[data-slot]` / 直接子节点选择器）、`client-packages-dynamic-plugins`（不 import `ui-slots` / `ui-primitives` / `ui-dockkit`）、`bundle-row-package-selection`、`session-panel-indicator-removed`、`session-store-package`、`client-ui-rewind-removed`、`sessionQuery.inspectSession` 移除（插件不用）。CUA / chat-tools / Node 24 等指南与本插件无关。

> 说明：`conversation.input.overlay` + 把固定面板 portal 到 `document.body` 是 DSH `ui-plugin` 实践文档所不建议的写法（它建议用分配好的槽位空间）；但该 slot 的官方说明明确写着“固定浮层必须 portal 到 document body，因为停靠的 composer 会包含它们”，且 0.3.0-rc.4 实测正常。升级时如果 overlay 的挂载方式改变，这是优先检查点之一。

---

## 宿主契约清单（升级时逐项看这里）

| # | 契约 / API | 插件用在哪 | 0.3.0-rc.4 核对结果 |
| --- | --- | --- | --- |
| 1 | **清单与挂载**：`dsh.bundle.patch`、`cordis.patch.yml`（只插自己一行）、host `index.js`（`apply()` 空、零导入）、`exports` / `files`、`engines.dsh`、`peerDependencies` | `package.json`、`cordis.patch.yml`、`index.js`、`scripts/check.mjs` | 通过；`include:dsh-promptclip` `enabled:true`、`fiberPhase:"active"`。 |
| 2 | **客户端模块加载**：`dsh.client {platform:'web', immediately:true, inject}`；`client.js` 尾部 `window.__ModuleLoader__.load({id:'dsh-promptclip', factory})`；factory 只 `require('react')` / `require('react-dom')`；模块 id 必须等于包名 | `package.json`、`scripts/build-client.mjs`、`client.js` | 通过；`client.js` 13 个模块、289 026 字节；slot 占用者已出现且 active。 |
| 3 | **Slot**：`conversation.input.overlay`（`list`、`session` 作用域）；`ctx.slots.inject(SLOT, () => ctx.slots.register({name, id:'promptclip', order:20, locale:'promptclip', inject:(sessionId)=>({...})}))`；owner props：`useInput`、`inputActions`、`sessionId`、`t` | `src/client/index.js`（注册）、`ui.js`（消费） | 通过；owner 是 `Nv`；`standardProps` 含 `useInput`、`inputActions`、`sessionId`；占用者 `promptclip`（order 20）`active:true`。 |
| 4 | **本地化**：`ctx.locale.register('promptclip', {zh, en})`；slot `locale` 注入 `t`；`zh` / `en` 是基线 id | `src/client/index.js`、`locale/*.json` | 通过；两种注册形式均合法，`register(ns,{zh,en})` 仍支持。 |
| 5 | **InputState**：`useInput(v => v)` 订阅整个对象；读取 `phase`、`draft`、`queue` | `ui.js`、`send-driver.js`、`host-queue.js` | 结构一致；**`phase` 新增 `'claimed'`**（已按上文适配）。`phase` 全集：`plain / adjudicating / claimed / submitting / sending`。 |
| 6 | **InputActions**：`setDraft(text)`、`submit()`、`captureInsertion()`（→ `{start,end,draftRev}`）、`insertText(text, span)`（返回 bool，`plain`/`claimed` 阶段允许） | `ui.js`、`send-driver.js` | 通过；均在。`captureInsertion`/`insertText` 失败时插件已有回退/放弃逻辑。 |
| 7 | **队列读取**：`InputState.queue` 行含 `id` 与 `content`；文本块 `{type:'text',text}`；图片/文件块 0.3 改为 `{type:'image'|'file', attachment}`（`ImageAttachmentRef` / `FileAttachmentRef`） | `host-queue.js` `stashPayload` / `describeQueueItem` | **已变更并适配**（两种形状都支持；引用图片通过 `readAttachment` 取字节）。 |
| 8 | **队列写入**：`sessions.scope(sessionId).get('conversation')` 的 face → `updateQueue(itemId, action)`，`QueueAction = {kind:'edit', content:[{type:'text',text}]} \| {kind:'remove'} \| {kind:'steer'}`；返回 RemoteResult（`ok:false` 带 `error`） | `host-queue.js` `createHostQueuePort`、`editAction`、`REMOVE_ACTION` | `edit` / `remove` 形状与出站行为未变（`steer` 未使用）；通过。 |
| 9 | **带附件投递**：`sessions.binding(id).session.prompt(blocks, 'queue')`；`blocks` 为文本块 + 图片 `{type:'image', mediaType, data, name?}` + 文件 `{type:'file', receiptId}`；返回 RemoteResult | `host-queue.js` `createHostPromptPort` / `imageBlock` / `stageFile` | `PromptContentPart` 未变；`session.prompt` 仍存在；通过。 |
| 10 | **纯文本投递**：scope face 上的 `conversation.send(text)`（只收纯文本） | `host-queue.js` `send` | 仍存在；纯文本必须走 composer（`send` 只收文本，带附件走 #9）。 |
| 11 | **附件上传**：`ctx.get('fileUpload').upload(sessionId, blob, name)` → `{ok:true, value:{receiptId, file}}` / `{ok:false, error}` | `host-queue.js` `stageFile` | 仍存在；通过。 |
| 12 | **队列图片字节读取（0.3 新增依赖）**：`sessions.binding(sessionId).session.readAttachment(attachment)` → `{ok:true, value:{attachment, data: Uint8Array}}` / `{ok:false, error}`；`attachment` 必须是完整引用 | `host-queue.js` `createHostQueuePort().readImage`、`stashQueueItem` | 仍存在；与 conversation 历史图片使用的是同一个读取器；未使用 URL / `fetch`。 |
| 13 | **可选服务查找**：`ctx.get('sessions')`、`ctx.get('fileUpload')`（不用写进 `inject`，取不到返回 `undefined` 并软失败）；`inject = ['slots','conversation','locale']` | `host-queue.js` `lookupService`、`src/client/index.js` | `ctx.get` 无需注入声明；通过。 |
| 14 | **浏览器 / DOM 假设**：composer 卡片与输入区靠**几何祖先探测**（不用固定 class、不依赖直接子节点）；`document.title` 以 `' — '` 分两侧，右侧等于 `DeepSeek Harness` 时左侧为会话名；面板固定浮层用 `ReactDOM.createPortal(..., document.body)`；全局 `document` `keydown` capture（Ctrl+Shift+X 等）与 composer 内 `paste` capture；`visibilitychange`、`pagehide`、`focus`、`pageshow`、`requestAnimationFrame`；`localStorage`、`IndexedDB` | `ui.js`（`draggableBox` / `composerRegion` 等）、`index.js`（`labelOf`、唤醒与 flush） | 0.3 改了部分 DOM 的 `data-slot` 结构，但插件不依赖它；`DocumentTitle` 仍是 `${title} — DeepSeek Harness`；通过。这些是**外观/交互层**依赖，坏了通常只影响位置或标题，不影响数据。 |
| 15 | **样式 token**：`--dsw-alias-*`（文字/背景/边框/品牌色等）、`--dsw-radius-lg|sm`、`--dsw-font-family`、`--dsw-font-xs-13-font-size`；全部带 fallback | `ui.js` 的 `CSS_TEXT` | 变量在 theme 源 CSS 中都存在；`Theme.listTokens` 只列 14 个 alias 色 token，**不是全集**，不代表缺失。 |
| 16 | **明确不依赖**（升级时不用管） | — | `configForms` / 设置命名空间、`sessionQuery.inspectSession`、`ui-slots`/`ui-primitives`/`ui-dockkit` 包、`useTheme`/`useMediaQuery`/`useMobile`、`[data-slot]` 结构、rewind、session panel、projection hooks、任何宿主内部 import、`fetch`/XHR/WS。 |

> DSH 0.3 的 `InputState` / `PromptContentPart` / `QueueAction` / `FileUpload` 等契约定义位置：安装目录的 `dsh-client-ui-conversation/src/client/contract/`、`dsh-api-session-controller/src/client/contract/session.ts`、`dsh-llm/src/types.ts`、`dsh-attachment/src/types.ts`、`dsh-client-file-upload/`。实时结构可先 `cordis_inspect`（`client` → `Slots.listSubTree` `{root:"conversation.input.overlay"}`、`client` → `Service.listService`）。

---

## 升级 DSH 时按这个顺序做

1. **升级前**：记下当前 DSH 版本（`cordis_inspect` → `Runtime.getVersion`，或关于页面）；把 `docs/COMPATIBILITY.zh.md` 与 `CHANGELOG.md` 过一眼；确保本地 `node scripts\check.mjs` 全绿；备份插件目录与 profile（`C:\Users\<你>\.dsh\profiles\<profile>\`）。
2. **升级后先看插件是否被跳过**：`plugin_manager list_bundles`（看 `dsh-promptclip` 的 `enabled` 与 `error`）。若出现 `incompatible-version`，说明只是 `engines.dsh` 没覆盖新版本；**不要**去改 DSH 文件或绕过兼容性豁免。
3. **读升级说明**：安装目录 `…\dsh\docs\upgrade-guide\` 里新版本区间的条目（重点看 manifest / client / slot / session / input 相关）。
4. **放宽版本**：把 `package.json` 的 `engines.dsh` 追加 `|| ^<新版本>`（带预发布后缀要原样写，如 `^0.4.0-rc.1`），必要时同步更新本文件“版本支持矩阵”和 `PUBLISH.md` 的核对值；`peerDependencies["@deepseek-ai/dsh"]` 也同步成同一范围——DSH 不读它，但别的工具看到 peer 只写了旧版本，会误判成“不支持 / 已禁用”。
5. **构建 + 测试**：
   ```powershell
   cd D:\Desktop\dsh-promptclip
   node scripts\build-client.mjs     # 重新生成 client.js（源码改了才需要；改 engines 不用，但跑一遍无害）
   node scripts\check.mjs            # 唯一闸门：编译/源码卫生/打包约束/全部单测（当前 361 项）
   ```
6. **重新启用**：用插件管理器打开该 bundle（`plugin_manager set_bundle {target:"dsh-promptclip", enabled:true}`，或界面里的开关）。本机是 `link:` 安装，改完源码即生效，无需重装；**不要**对已 `link:` 的包再执行 `dsh plugin add`（会被当成已安装而拒绝）。
7. **确认真的加载了**：
   - `plugin_manager list_plugins` 里应有 `include:dsh-promptclip`，`enabled:true`、`fiberPhase:"active"`；
   - `cordis_inspect` → `{platform:"client", provider:"Slots", method:"listSubTree", input:{root:"conversation.input.overlay"}}` → `occupants` 里有 `promptclip`（`order:20`、`active:true`）；
   - 打开 DSH 页面看 composer 右上角是否有剪贴板图标；`console` 里不应有 `[promptclip]` 报错。
8. **按下面清单手测**，特别关注“本轮适配项”：纯文本发送（有/无 `/` 命令）、带图片/文件发送、队列带图片行“回到暂存队列”、队列编辑/删除、重启恢复。

## 升级后的手测清单

- [ ] 图标出现在输入框右上角；点击能展开/收起；拖动能移动，刷新后位置保留。
- [ ] 面板顶栏整条都能拖动：标题、标题右侧空白、按钮上方顶边距、左右侧边距均可移动面板；顶栏的定时/发送停止/关闭按钮仍正常点击且不移动面板；从禁用的顶栏按钮上按下拖动也不会拖走面板。
- [ ] 新建批次、改名、删除、切换；双击编辑条目；拖拽排序。
- [ ] 暂存纯文本并发送：空输入框、已有草稿、agent 忙碌（应进 DSH 队列）、以及**输入框里有 `/` 命令 chip（`claimed`）**时发送——不应 20 秒超时。
- [ ] 条目以 `/` 开头：按命令发送，和手敲行为一致。
- [ ] 带图片条目发送（`session.prompt`）；带普通文件条目发送（`fileUpload.upload` → 队列）；缺服务时报对应失败原因且条目保留。
- [ ] 长粘贴（composer 内）询问：直接发送 / 收进剪贴板 / 粘贴回去；`claimed` 阶段不应破坏命令 chip；`Ctrl+Shift+X` 把草稿收进剪贴板。
- [ ] DSH 队列区：显示等待中的消息；编辑（`✎`）→ 保存；删除（`✕`）；带图片行 `↺` 回到暂存队列（内容、图片都在，且队列里已移除）；带文件行 `↺` 禁用且提示原因；“全部回到暂存队列”的计数正确。
- [ ] 发送中停止：未发条目保持 pending；已发条目进发送历史；在尝试或重试等待期被停止的条目显示“已停止”并保留原因；首次尝试前被跳过的条目不进历史。
- [ ] 发送历史覆盖本会话全部批次，最近尝试在前，带所属批次、尝试时间与尝试次数；头部仅对失败/已停止/已过期/未完成显示 `n 条未成功`；失败/已停止条目仍留在待发可编辑，历史行只读；历史失败行 `▶` 原地重发、`↺` 重新入列并离开历史、`✕` 两处同步删除；刷新后历史与尝试记录保留；旧文档的已发/失败条目入历史但不臆造时间或次数。
- [ ] 失败自动重试（默认关闭）：开启后瞬时失败自动补发且批次顺序不变；次数耗尽才标 `failed` 并继续后项；关闭时首次失败即止；`ⓘ` 说明重复发送风险；刷新后开关与次数保留。
- [ ] 刷新/重启 DSH：批次、条目、面板位置、长粘贴偏好恢复；别的会话看不到本会话暂存。
- [ ] 中英文切换：面板与提示无缺失 key、无乱码。
- [ ] 看 console：无 `[promptclip]` 报错、无未捕获异常。

## 出问题时先看哪里、改哪里

| 症状 | 先查 | 主要改动点 |
| --- | --- | --- |
| 插件被标 `incompatible-version` / 不出现在列表 | `plugin_manager list_bundles` 的 `error.requirements` | `package.json` → `engines.dsh` |
| 插件启用但界面没图标 | console `[promptclip] failed to start…`；`Slots.listSubTree` 是否有 `promptclip` | `src/client/index.js`（启动 / 注册）、`ui.js`（`SurfaceBoundary`、`hasUsableFace`） |
| 面板位置怪、拖不动、被裁切 | 实际 DOM 里 composer 卡片的层级与尺寸 | `ui.js` 的 `draggableBox` / `composerRegion` / `CSS_TEXT` 的 `--dsw-*` token（都有 fallback；可临时加宽探测阈值） |
| 纯文本发送一直等 / `timeout` | 新 `InputState.phase` 是否又多了阶段、`submit()` 语义 | `send-driver.js` 的 `IDLE_PHASES` / `BUSY_PHASES` / `waitSettled` |
| 带图 / 带文件发送失败 | `PromptContentPart`、`session.prompt`、`fileUpload.upload` 的现状 | `host-queue.js` `createHostPromptPort`、`imageBlock`、`stageFile` |
| 队列编辑 / 删除失效 | `QueueAction` 形状、`updateQueue` 返回值 | `host-queue.js` `createHostQueuePort`、`editAction`、`REMOVE_ACTION` |
| 队列带图片行“无法搬回” | `InputState.queue` 的图片块形状、`ImageAttachmentRef` 字段、`session.readAttachment` | `host-queue.js` `stashPayload`、`stashQueueItem`、`readImage`；必要时同步 `locale/*.json` 的 `queue.reason*` 文案 |
| 中英文缺字 / key 名原样显示 | 新 slot 的 `locale` / `t` 注入是否变化；字典 key 是否齐全 | `src/client/index.js`（`locale.register`）、`locale/zh.json`、`locale/en.json` |
| 长粘贴 / `Ctrl+Shift+X` 失效 | 键盘 / paste 事件是否仍走 `document` capture；composer 区域探测 | `ui.js` 的 `onPaste`、全局 `keydown` effect、`composerRegion` |
| 会话副标题不对 | `document.title` 是否仍为 `"<标题> — DeepSeek Harness"` | `src/client/index.js` `labelOf`（仅外观；失败回退“本会话”） |

排查顺序始终是：**console → plugin manager 状态 → `cordis_inspect` 实时 slot / service → 源码契约 → 改适配层 → 补测试 → `node scripts\check.mjs`**。

---

## 分享 / 发布到 GitHub、npm 之前

- **占位符已填**：`package.json` 的 `author.name`、`homepage`、`repository.url`、`bugs.url`，`LICENSE` 的版权行，`market/index.json` 里的 `author` / `homepage` / `repository` 都已指向 `potato-666-a` 与 `https://github.com/potato-666-a/dsh-promptclip`（改完 `package.json` 后重跑 `node scripts\make-index.mjs`）。
- **`link:` 只属于本机**：`C:\Users\<你>\.dsh\profiles\desktop\package.json` 里的 `"dsh-promptclip": "link:D:/Desktop/dsh-promptclip"` 不要发给别人。别人安装应走：
  - npm 发布后：`dsh plugin add dsh-promptclip`（或按 `PUBLISH.md` 建索引源，在「发现」里安装）；
  - 直接 GitHub / 本地：用 DSH 支持的 git URL / 本地路径安装方式，并让包名 `dsh-promptclip` 出现在 profile 的 `dsh.profile.bundles`（详见 `PUBLISH.md` 与 DSH 插件文档）。
- **已预构建 `client.js` 并随包提交**：别人安装不需要 `pnpm install` / 构建步骤；只有改 `src/` 才需要 `node scripts\build-client.mjs`。`files` 白名单已包含 `docs/`（含本文件）、`src/`、`locale/`、`icon.svg`、`cordis.patch.yml`；`test/`、`scripts/`、`market/` 不进 npm 包。
- **没有个人数据 / 凭据 / 机器路径** 在包内：搜 `YOUR-`、`D:\`、`C:\Users` 即可核对（本文件与 `PUBLISH.md` 的示例路径除外）。
- **发布前核对**：`node scripts\check.mjs` 全绿；`npm.cmd pack --dry-run` 清单符合 `PUBLISH.md`；`market/index.json` 的 `versions[].engines.dsh` 与 `package.json` 一致、版本号与发布时间戳正确；`package.json` 的 `version` 要 bump 才能发新版（当前 0.1.0 尚未发布）。
- **版本记录**：每次兼容性修复都写进 `CHANGELOG.md`，并更新本文件的版本矩阵与“为 DSH x 做的适配”一节。

## 未覆盖 / 已知边界

- 本文件所有“0.3.0-rc.4 通过”结论来自：361 项离线单测 + 0.3.0-rc.4 运行时源码/产物核对 + 本机实际加载（host 行与 client slot 占用者 active）。**没有**在真实 0.3.0-rc.4 窗口上逐项完成上头手测清单的全部鼠标/键盘交互。交互层另行用无头 Chrome + 真实 `client.js` + 真实 React（独立 profile、CDP 真实鼠标/键盘/文件选择，合成剪贴板粘贴与文件拖入）验证；该测试桩位于维护者本机 `tmp` 目录，**不随包发布、也不由 `npm run check` 运行**：46 项 UI 场景（其中 3 个曾记录为已知 bug 的用例现已通过，另含侧边栏开合时的输入框跟随回归、失败自动重试的开关/次数/持久化、瞬时失败补发、耗尽后继续后项与带图 host prompt 补发；发送历史的已发/失败混排、头部徽标、批次/时间/次数、失败待发行编辑、历史行 `▶` 恢复、重试等待期停止、跨批次顺序、刷新持久化、旧文档条目、等待重试/未完成/已过期状态与重新入列/空状态生命周期；以及面板整条顶栏拖动、顶栏按钮与禁用按钮不误拖）与独立的 15 项拖拽套件在最终 bundle 上分别跑出 46/46、15/15（UI 套件连续两遍全绿）。它是重建的宿主/composer 桩，不是真实 DSH 窗口；真机手测清单（尤其队列带图回到暂存、`claimed` 阶段发送、拖拽/缩放、开合侧边栏、自动重试在真实宿主拒绝/超时下的表现）仍需装包后人工复跑。
- 只实测了 0.3.0-rc.4；0.3.x 后续版本、0.3.0 正式版、0.4+ 未验证，`engines.dsh` 故意不覆盖 0.4。
- `document.title` 解析、composer 卡片几何探测、CSS token 属外观层：变化时只影响标签/位置/字号，不丢数据；对应位置见“出问题时先看哪里”。
- 队列图片回到暂存依赖 `session.readAttachment`（0.3 新增的宿主契约）；若未来它被移除/改名，该功能会按“无法搬回”处理而不会崩，改 `host-queue.js` 的 `readImage` 即可。
- 带普通文件的队列行始终只能删除、不能搬回（DSH 不向浏览器提供文件字节）；与 0.2 一致。
- `dsh.client.immediately: true`（提前加载）在 0.3.0-rc.4 允许且实测可用；若未来该字段语义变化，可评估去掉（默认惰性加载）。
