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
3. 该会话所有仍可达的子代理后代（同一个会话树）；
4. 通过 `api-session/removed` 广播，已连接的页面无需刷新即丢掉该行。

**不会**动：工作区记录、工作区成员账本、置顶/归档集合、附件、其它任何对话。

## 更新记录

- **1.1.2** — 修投影缓存根路径：原来固定用 `<DSH_HOME>/storages`，可 `storage-json` 的 root 是可以被 profile / `--patch` 改掉的（便携工作区就是改到盘上）。于是删除时既查不到缓存记录（幽灵对话仍被判 `not-found`），也删不到真正的缓存文件（删完重开对话又回来）。现在先向已挂载的 JSON 后端（`storage.backend.json`）要它的 `root`，拿不到才退回 `<DSH_HOME>/storages`。
- **1.1.1** — 修「幽灵对话」：磁盘日志目录已经不在（归档后清理、空白会话从未落盘、或日志被外部删掉），但侧栏行与投影缓存记录还在时，旧版后端会以 `404 log-missing` 拒绝，于是这条对话永远删不掉。现在只要还留有投影缓存记录 / snapshot / 驻留会话中的任意一种痕迹就判定为**可删除**，删除时照常清理缓存记录并广播 `api-session/removed`；只有完全无痕迹的 id 才返回 `not-found`。响应里新增 `logMissing` 标记（`units` 为空即说明只剩缓存记录）。
- **1.1.0** — 按工作区分组的删除面板，隐藏未命名对话。
- **1.0.x** — 会话菜单里的单条永久删除。

## 安装

### 方式零：从插件源安装（索引）

DSH 插件市场 → `索引源` → 添加下面这条 URL：

```
https://raw.githubusercontent.com/littlekeyduck/dsh-conversation-admin/main/index.json
```

「发现」里就会出现 **对话管理**，安装参数是索引里按 commit 固定好的
`git+https://github.com/littlekeyduck/dsh-conversation-admin.git#<commit>`，
以后升级只需在 `index.json` 的 `versions` 里追加新版本条目（旧条目保留）。

`index.json` 是插件市场的 format 1 索引，插件条目只有一条（本插件），字段与
校验规则见 `@deepseek-ai/dsh-plugin-market-index`。

> **索引读不到时**（典型症状：插件市场里显示「无法读取此索引」）。DSH 主进程用的是
> Node 的 `fetch`，它对 `raw.githubusercontent.com` 走 IPv4 时会被重置（`ECONNRESET`），
> 而系统 `curl` 走 IPv6 是通的——所以浏览器/curl 能打开不代表插件市场能读。换下面任意一条
> 镜像地址即可：
>
> ```
> https://gh-proxy.com/https://raw.githubusercontent.com/littlekeyduck/dsh-conversation-admin/main/index.json
> https://ghproxy.net/https://raw.githubusercontent.com/littlekeyduck/dsh-conversation-admin/main/index.json
> https://gcore.jsdelivr.net/gh/littlekeyduck/dsh-conversation-admin@main/index.json
> ```
>
> 前两条是反代，`gh-proxy.com` 基本实时的；jsDelivr 的 `@main` 会缓存几分钟到几小时。要**立刻**拿到刚推的版本，把 `@main` 换成具体 commit（`@<commit>` 不走分支缓存）：
>
> ```
> https://gcore.jsdelivr.net/gh/littlekeyduck/dsh-conversation-admin@4d01c1a/index.json
> ```

### 一个索引放多个插件

索引（format 1）本身就是一个**插件清单**：一个 `index.json` 就是插件市场里的一个「源」，`plugins` 数组里放几个对象，那个源下面就显示几个插件。本仓库的 `plugins[]` 现在有两条（对话管理、移动工作区），所以「Littlekeyduck 插件源」下拉里能看到两个。

一条插件的最小形状：

```json
{
  "name": "dsh-portable-workspace",          // 必须是合法 npm 包名，且要和包自己的 name 一致
  "title":    { "zh": "移动工作区", "en": "Portable Workspace" },
  "description": { "zh": "…", "en": "…" },
  "author": "littlekeyduck",
  "homepage": "https://github.com/…",        // 绝对 URL，可带 #readme
  "repository": { "url": "https://github.com/littlekeyduck/dsh-portable-workspace" },
  "icon": "https://raw.githubusercontent.com/littlekeyduck/dsh-portable-workspace/main/icon.svg",
  "metadata": { "keywords": ["dsh", "portable"] },
  "versions": [
    {
      "version": "0.1.19",                    // 精确 SemVer，升序降序都行，校验器会降序排
      "publishTimestamp": 1796910433,          // Unix 秒
      "source": {
        "type": "git",
        "url": "https://github.com/littlekeyduck/dsh-portable-workspace",
        "commit": "062403baef7036936f87f20f0abc9eb4091017f4"   // 40 位小写 hex，必填
      },
      "engines": { "dsh": ">=0.2.1-rc.5" }     // SemVer range
    }
  ]
}
```

几个容易踩的点：

- `icon` 用相对路径时是相对**索引 URL** 解析的，两条插件都写 `icon.svg` 会都指到本仓库的图标；跨仓库就写绝对 `https://`。
- 同一个插件要升级，是在它自己的 `versions` 里**追加**新条目（旧条目保留，装老版本的人还能装），不是新增一条插件。
- `name` 必须和包 `package.json` 的 `name` 对得上；装的时候市场拼的是 `git+<source.url>#<commit>`（带 `path` 时追加 `#path:`），**这个名字只用于展示与索引**。
- 字段校验规则见 `@deepseek-ai/dsh-plugin-market-index`，本地可以先跑一遍再推：

```js
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
parseMarketIndex(JSON.parse(text), 'https://raw.githubusercontent.com/.../index.json')
```

- 想在同一个源里加第三个插件：再往 `plugins[]` 里塞一个对象，推上去，市场里点刷新即可。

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
- 拒绝的是**正在运行的工作**，不是「热」会话：判断走组合后的 `workspace/session-activity` waterfall（回合、后台任务、子代理、提醒），和官方归档流程同一个 seam；空闲但驻留在内存里的会话照常删除，删除后再复检一次目录，避免延迟写回把日志复活。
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
- 只支持当前的 DSH 客户端（`0.2.1-rc.2` 验证）；不承诺旧版本兼容。

## 许可

MIT，见 [LICENSE](LICENSE)。
