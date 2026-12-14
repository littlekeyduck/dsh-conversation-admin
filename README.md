# dsh-conversation-admin

给 DSH（DeepSeek Harness）Web GUI 的侧栏加一个**真正删除对话**的能力。官方 GUI 只能「归档」：归档只是把行从列表里藏起来，`session.v*.jsonl.zstd` 和投影缓存仍然躺在磁盘上，越攒越多。这个插件补上缺失的那一步，并且提供**按工作区分组**的批量删除面板。

> 一个独立的 DSH bundle 插件：Host 半边提供一条 `/api` 内部路由，Client 半边只做加法（菜单项 + 侧栏底部入口 + 弹窗），不替换任何官方 UI。

## 功能

| 位置 | 内容 |
| --- | --- |
| 会话 `…` 菜单 | 在 `置顶 / 重命名 / 分叉 / 归档 / 会话 ID` 之后新增红色 `删除对话`，二次确认后从磁盘永久删除 |
| 侧栏底部 | `批量删除对话` 入口，打开按工作区分组的删除面板 |
| 删除面板 | 每个工作区一个分区：分区标题吸顶、自带复选框与 `清空该工作区` 行内确认；未命名（空白）对话不列出；行区独立滚动 |

一次删除会同时清掉：

1. 会话在持久化根下的目录 `<root>/<project-key>/<encoded-id>/`（含 `session.v<N>.jsonl.zstd`）；
2. 投影缓存记录 `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`；
3. 会话在 Session store 里的**驻留条目**（侧栏列表是「持久化日志 ∪ `ctx.sessions.list()`」，只删文件的话 F5 会从内存把这行重新建出来）；
4. 该会话所有仍可达的子代理后代（同一个会话树）；
5. 会话在每个工作区账本里的登记，以及旧版本可能留下的归档标记；
6. 通过 `api-session/removed` 广播，已连接的页面无需刷新即丢掉该行。

删除**不写归档标记**：归档是用户可见的状态（侧栏切到「显示已归档」就能看到、还能取消归档），而删掉的对话不该留下任何可回来的形态。旧版（1.1.x）留下的墓碑会在启动时清掉：归档集合里某个 id 已经没有日志、却又还驻留在内存里，就先摘掉内存条目再取消归档。

**不会**动：其它对话、附件、置顶集合、以及工作区本身的目录。

## 更新记录

- **1.2.0** — 修「删掉的对话变成已归档，还跑到未分组去」。1.1.3 用归档集合当持久隐藏：行是藏住了，但它同时把 id 从工作区账本里摘掉，于是这条对话以「已归档」的形态出现在侧栏的 `未分组`（读者一旦开着「显示已归档」就看得见），而这正是「删除」最不该留下的样子。根因还是内存：`sessionQuery.listSessions()` 把驻留会话并进列表，插件又拆不掉别人的 Session（detach 能力只交给创建它的 fiber）。现在的口径是：**删除 = 列表里没有它**。删完目录与缓存后直接摘掉 Session store 里那条驻留条目（删前先核对该条目自身的 `session.id`，核对不上就什么都不动），再复检 `get()`；一旦确认列表不再有它，就顺手取消归档、清掉工作区登记，全程不碰归档集合。只有 store 形状认不出来、条目摘不掉时，才退回 1.1.3 的归档兜底（`hidden: 'archived'`），保证行绝不复活。启动清理同样升级：没日志的墓碑会先摘内存条目再取消归档。
- **1.1.3** — 修「删掉以后按 F5 又回来」。根因不在磁盘：侧栏列表由 `sessionQuery.listSessions()` 生成，而它把**持久化日志**和 `ctx.sessions.list()` 里的**驻留会话**并起来。一个被打开过的对话会整宿留在内存里（只有持有它 `AgentHandle` 的 owner 才能拆），所以只删文件的话，F5 会从内存里把这行重新建出来。那次用的是先 `workspaceRegistry.archiveSession()` + 逐个 `Workspace.detachSession()` 写持久化隐藏标记；下一次启动时会清掉已经没有 Session 支撑的标记。顺带把目录删除改成带重试：Windows 上正在写的句柄会让第一遍 `rm` 失败，现在会重试并在结果里回报 `locked`。
- **1.1.2** — 修投影缓存根路径：原来固定用 `<DSH_HOME>/storages`，可 `storage-json` 的 root 是可以被 profile / `--patch` 改掉的（便携工作区就是改到盘上）。于是删除时既查不到缓存记录（幽灵对话仍被判 `not-found`），也删不到真正的缓存文件（删完重开对话又回来）。现在先向已挂载的 JSON 后端（`storage.backend.json`）要它的 `root`，拿不到才退回 `<DSH_HOME>/storages`。
- **1.1.1** — 修「幽灵对话」：磁盘日志目录已经不在（归档后清理、空白会话从未落盘、或日志被外部删掉），但侧栏行与投影缓存记录还在时，旧版后端会以 `404 log-missing` 拒绝，于是这条对话永远删不掉。现在只要还留有投影缓存记录 / snapshot / 驻留会话中的任意一种痕迹就判定为**可删除**，删除时照常清理缓存记录并广播 `api-session/removed`；只有完全无痕迹的 id 才返回 `not-found`。响应里新增 `logMissing` 标记（`units` 为空即说明只剩缓存记录）。
- **1.1.0** — 按工作区分组的删除面板，隐藏未命名对话。
- **1.0.x** — 会话菜单里的单条永久删除。

## 安装

### 方式零：从统一插件源安装（索引）

本插件和其它 littlekeyduck 插件都收在同一个源里：[`dsh-plugins`](https://github.com/littlekeyduck/dsh-plugins)。

DSH 插件市场 → `索引源` → 添加：

```
https://raw.githubusercontent.com/littlekeyduck/dsh-plugins/main/index.json
```

「发现」里就会出现 **对话管理**（以及移动工作区等其它插件），安装参数是索引里按 commit 固定好的
`git+https://github.com/littlekeyduck/dsh-conversation-admin.git#<commit>`。

> 读不到索引时换反代：DSH 主进程用的是 Node 的 `fetch`，访问 `raw.githubusercontent.com` 走 IPv4
> 会被重置（`ECONNRESET`），浏览器/`curl` 能打开不代表插件市场能读。
>
> ```
> https://gh-proxy.com/https://raw.githubusercontent.com/littlekeyduck/dsh-plugins/main/index.json
> https://ghproxy.net/https://raw.githubusercontent.com/littlekeyduck/dsh-plugins/main/index.json
> https://gcore.jsdelivr.net/gh/littlekeyduck/dsh-plugins@main/index.json
> ```

索引格式、加新插件 / 发新版本的流程、字段与踩坑点，统一写在
[`dsh-plugins` 的 README](https://github.com/littlekeyduck/dsh-plugins#readme)。本仓库不再自带 `index.json`。

### 方式一：作为 bundle 安装（推荐）

在 DSH 里用插件管理器把本仓库的目录作为 bundle 安装：

```
plugin_manager install_bundle  target=<本仓库的绝对路径>
```

安装后 `cordis.patch.yml` 会插入一行 `conversation-admin`，侧栏底部的 Plugins 页面即可看到并开关它。

### 方式二：手工注册（pnpm store 不可用时）

复制或 junction 到 profile 的 `node_modules`，并把包名加入 profile `package.json` 的 `dsh.profile.bundles`：

```powershell
$repo = "C:\path\to\dsh-conversation-admin"
$profile = Join-Path $env:DSH_PROFILE_DIR "node_modules\@local\dsh-conversation-admin"
New-Item -ItemType Junction -Path $profile -Target $repo
```

```jsonc
// <profile>/package.json
{
  "dsh": { "profile": { "bundles": ["@local/dsh-conversation-admin"] } }
}
```

重启 DSH 后生效。改名 / 换 scope 时，`cordis.patch.yml` 里的 `name`、上面的 junction 路径、`dsh.profile.bundles` 三处要一起改。

## 配置

Host 端只有一个可选字段（`cordis.patch.yml` 里该行的 `config`）：

```yaml
- id: conversation-admin
  name: '@local/dsh-conversation-admin'
  config:
    sessionRoot: 'D:\custom\sessions'   # 默认取 Session 持久化服务的 root
```

## 安全模型

- 路由位于既有 `/api` 通道内，走浏览器 Cookie 鉴权，仅 owner Peer 可用，响应 `no-store`，只接受 `SESSION_ID_PATTERN` 形状的 id，单次最多 200 个，无路径拼接。
- 拒绝的是**正在运行的工作**，不是「热」会话：判断走组合后的 `workspace/session-activity` waterfall（回合、后台任务、子代理、提醒），和官方归档流程同一个 seam；空闲但驻留在内存里的会话照常删除，删除后复检一次目录，避免延迟写回把日志复活。
- 删除结束时摘掉的是 Session store 里那条**驻留条目**，不是别人的 fiber：`dsh-session` 没有公开的 remove 接口（detach 能力只交给创建者），所以这里按「entry 自己声明的 `session.id`」核对后删掉那条 Map 记录——核对不上就不动，返回 `evicted: false` 并退回归档兜底。资料来源是 store 的 `get()`/`list()`，删除前后都复检，所以成功与否是观测结论，不是假设。
- 全程不写归档集合：官方侧栏、搜索都读它，而「删除」不该留一个能被「显示已归档」重新翻出来的形态。只有摘不掉驻留条目时才退回 `workspaceRegistry.archiveSession` 兜底，并在响应里标明 `hidden: 'archived'`。
- 正在查看的对话（`retainedBy.mainView`）在弹窗里不可选，避免在打开的正文下面把会话抽走。
- 日志已不在（只剩投影缓存记录）的对话仍然可删：此时返回 `200` 并带 `logMissing: true`，删除只清理缓存记录；完全无痕迹的 id 返回 `not-found`，正在运行的工作返回 `in-use`。
- 投影缓存的根路径先问已挂载的 `storage.backend.json` 要 `root`（`--patch` / 便携工作区把它改到盘上也一样准），拿不到才退回 `<DSH_HOME>/storages`。
- `{ "preview": true }` 只解析目标不写盘，回报 `warm` / `writer` / `activity` 观测值。

## 结构

```
index.js              Host 半边：两条 Fetch 路由（delete / children）
client.js             Client 半边：菜单项、侧栏入口、两个弹窗、locale 字典
cordis.patch.yml      bundle 层：插入 conversation-admin 行
locale/{zh,en}.json   插件在 Plugins 页面的标题与描述
icon.svg              插件图标
```

## 开发与验证

- `client.js` 是纯 JS 的 `window.__ModuleLoader__.load({...})` 懒工厂，不需要构建；改完 DSH 的 client-hmr 会在 ~500ms 内重新发布 bundle（rev 变化）并热替换到已连接的页面。
- 语法：`node --check client.js`；字典键集：`zh` 与 `en` 必须一一对应。
- Host 行为：`node test/delete.test.mjs`。用假 ctx 驱动那条真实路由，覆盖热会话删除（含 store 条目摘除）、store 形状认不出来时的归档兜底、日志已消失的幽灵对话、启动清理（墓碑摘除 / 真归档保留）、preview 与非法 id。
- 只支持当前的 DSH 客户端（`0.2.1-rc.2` 验证）；不承诺旧版本兼容。

## 许可

MIT，见 [LICENSE](LICENSE)。
