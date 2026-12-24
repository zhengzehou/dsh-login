# dsh-login

[English](./README.md) | 简体中文

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web GUI 加上**登录页、用户账号和会话隔离**的插件：访问先登录，普通用户互相看不见对话，管理员在 GUI 内管理所有账号。

| 登录页 | 用户管理（设置 → 用户管理） |
|:---:|:---:|
| ![登录页](images/login.png) | ![用户管理](images/users.png) |

## 这个插件解决什么问题

DSH 的 Web GUI 本身**没有登录**——它按“单用户、localhost”设计。只要把服务绑到 `0.0.0.0`（手机访问、局域网共享、团队共用），**网络上任何人都能直接打开你的 GUI**：看到全部对话、用你配置的模型密钥消耗额度，甚至修改宿主配置。

`dsh-login` 把它变成一个多用户部署：

- 🔐 **登录墙** —— 页面、静态资源、SPA 路由、API、WebSocket 全部要求有效会话，未登录一律跳转 `/login`
- 👥 **多账号** —— 首次访问创建管理员账号，其余用户由管理员在 GUI 里直接新建，无需命令行
- 🙈 **会话隔离** —— 普通用户只能看到、操作**自己**的对话（含其派生的子代理/分叉）；桥墙对普通用户拒绝白名单外的方法，并把 `session.list`/`session.search`/`workspace.list` 响应收窄为自己拥有的会话；dispatch-seam 守卫对每次分发做归属校验（含 `workspace.follow` 流的逐用户帧过滤）；其他人的会话、消息、工作区一律不可见；凭据、宿主设置等管理域整体禁用
- 🎭 **整 UI 角色门** —— 普通用户的页面在返回前会过滤客户端引导图（`window.__DSH_BOOT__`），admin 专属 UI 插件不再挂载（`uiRoleGate`，默认开）
- 🛠 **用户管理** —— 主界面左侧栏的管理员专属「用户管理」入口（点开即整版面版块）；在主界面里它是一张完整的整页：页头（hero）、账户总数 / 在线 / 已禁用 三个统计块，之后再按块划分（带首字母头像列与细线行的账户列表、新建用户、访问白名单、以及「登录与访问」块——四个开关以细分隔行呈现）；在「设置 → 用户管理」里仍保持紧凑的卡片栈。版块内的「侧边栏显示」开关可即时隐藏/显示该入口；内含最后登录时间、在线会话数、重置密码、禁用、删除；禁用/删除/改密会**立即吊销**该用户的现有会话。「设置 → 用户管理」始终保留，作为回退入口
- 👑 **管理员例外** —— 管理员不受隔离限制，可见全部会话，可配置宿主
- 🚪 **登出** —— 每个用户的设置面板里都有登出入口
- 🌐 **远程访问友好** —— 通过 frp/隧道或局域网 IP 访问 GUI 无需手改 `trustedHosts`：`/api` 主机信任围栏使用「实时有效集」（LAN 字面量 + `trustedHosts` + 已学习主机），且任何成功登录都会把请求 Host 学进持久化白名单，可在「设置 → 用户管理」里增删管理
- 📡 **局域网访问开关** —— 「设置 → 用户管理」里的开关把 `webserver` 的绑定地址写入当前 profile 的 `cordis.patch.yml` 并热重载，无需手改 YAML、也无需重启整机。优先写 `host: 0.0.0.0`；DSH ≥ 0.2.1-alpha.2 的内核拒绝通配地址（安全限制），此时自动改绑本机局域网 IPv4 并在面板给出访问地址；插件同时在 `127.0.0.1` 的同端口做回环 TCP 转发，本机地址与局域网地址同时可用。关闭时先停掉回环转发再还原继承的绑定（默认为回环）。宿主没有 `configEditor` 服务时接口返回 501，面板直接展示可粘贴的 YAML。

## 集群与数据库状态

默认仍使用 `dataDir` 下的本地 JSON 文件。需要在 DSH profile 中按 `dsh-storage-db` 文档启用 `@houze/dsh-storage-db/credentials` 运行时入口；仅安装插件、保存数据库配置或初始化表结构不会切换 dsh-login。该入口提供 `credentials-runtime` 后，dsh-login 会把会话、ownership、可信主机和运行时开关写入数据库 credential records（`dsh-login/shared-state-*`）；账号数据也沿用 credentials provider。未启用该 provider 时，原有文件逻辑不变。

首次切换到数据库时，会以当前节点的 `sessions.json`、`ownership.json`、`trusted-hosts.json` 和设置文件作为迁移种子；已有数据库记录始终优先。迁移前请备份这些文件。需要使用支持事务型 `modifyRecord` 的 MySQL 或 SQLite 配置；当前 DorisDB provider 不支持该接口，dsh-login 会在启动时明确报错，不会回退到本地数据。

集群节点必须连接同一数据库，并使用相同的 credentials 加密密钥和插件配置。会话记录包含 bearer token，生产部署应设置 `DSH_STORAGE_DB_ENCRYPTION_KEY` 并限制数据库访问。状态在数据库更新后由节点轮询同步（约 500ms）；同步期间鉴权 API 使用本地同步缓存，因此跨节点登出、ownership 变更存在短暂传播延迟。数据库读写错误会写入宿主日志；受影响状态缓存会清空以拒绝访问，连接恢复后再从数据库加载。

数据库只保存登录状态和归属等元数据，**不会保存用户工作目录里的会话/文件内容**。多节点部署还需把 `workspaceRoot` 配置为所有节点均可访问的同一共享文件系统路径，并确保权限、路径映射一致。若配置了 dsh-storage-db 的 `sharedWorkspaceRoot`，且 dsh-login 的 `workspaceRoot` 留空，dsh-login 会采用该共享根目录为默认工作区根；手动设置的 `workspaceRoot` 优先。修改共享根目录后需重启 DSH；已有工作区和文件不会自动搬迁。

---
## 当前状态

**当前源码：`@islibaodong/dsh-login@0.4.1`（未发布）** —— 已适配 DSH **0.4.0-alpha.1**（线面 335、三桶 198 / 136 / 1，Node 下限 `^24.22.3 || >=26.13.1`）；同一构建同时支持 **0.3.x**（0.4 下架的 10 个方法作为 0.3 兼容条目保留，实际桶为 205 / 139 / 1）。Node 26 + 0.4.0-alpha.1 全量测试 **30 文件通过 / 1 文件失败（6 个 loopback-relay 用例因环境无法绑定 `127.0.0.2` 失败；0.3 周期遗留的 8 个全组合基线失败现已通过）**。最后一个已发布版本是 0.3.20（跟随 DSH 0.2.3-alpha.2）。各版本详细说明见 [GitHub Releases](https://github.com/islibaodong/dsh-login/releases)。本次适配见 [`docs/adapt-dsh-0.4.0-alpha.1.md`](docs/adapt-dsh-0.4.0-alpha.1.md)，上一次见 [`docs/adapt-dsh-0.3.0-rc.1.md`](docs/adapt-dsh-0.3.0-rc.1.md)。

0.3.20 适配 **0.2.3-alpha.2** 并修好了它暴露的那一个回归：**根路由**。alpha.2 本身是「仅 vendor + Node 下限」的版本（cordis 4.2.0-alpha.1、schemastery 3.20.0-alpha.1、loader 1.2.0-alpha.1，`packages/` 下只有三处改写注释），因此线面**逐字节不变**，仍为 **264 个方法**（146 user / 117 admin / 1 host-internal）。但 alpha.1 已经给核心加了一条精确 `/` 路由（`packages/client/remote-connection/src/index.ts:150`，`kind:'exact', path:'/', auth:'anonymous'`，提交 `5313ad4bfa`）：匿名访问得到核心自己的「Connect to this Host」卡片，**已登录**浏览器则被交给 `readResource('index.html')`——而当 fallback 席位持有的是 *handler*（dsh-login 正是如此）时它回 **404**。alpha.2 实测：匿名 `/` → 401 核心卡片而非 `302 /login`，owner `/` → 404。重复注册 `(kind, path)` 会被拒绝，核心路由无法替换；0.3.20 改为在 **`webserver/request` 瀑布**（先于命名路由分发）上接管 GET/HEAD `/`（不带 `token` 参数），交给插件自己的网关（`src/root-route.ts`）——登录墙恢复（`302 /login`，或带 minted peer 渲染的首页），而 `/?token=…` 仍落到原生 token 监听器。alpha.2 也是这条线上**第一个能从 npm 启动**的 alpha（此前缺失的 `cordis-plugin-loader` 导出已发布），因此本版本在 Node **24.22.3** 上完成真实 npm 运行时验证（上游新下限是 `^24.22.3 || >=26.13.1`）。上游仍无多用户模型（见「上游多用户观察」）。细节见 [`docs/adapt-dsh-0.2.3-alpha.2.md`](docs/adapt-dsh-0.2.3-alpha.2.md)。

0.3.19 是自 0.2.1-alpha.x 以来第一个不得不适配**准入架构变化**（而不只是线面变化）的版本。DSH 0.2.3-alpha.1 给每条 webserver 路由加了 `auth` 规则（默认 `'required'`），用 `webserver/authorize` bail 事件决定准入，把真实的 `PeerScope` 交给处理器（含首页渲染），并**删除了 `connection.browserAuth` / `connection.authorizeIndex`**，改用 `connection.authentication` provider 注册表（浏览器 cookie 移到独立的 `dsh-host-authentication-token` 插件）。dsh-login 因此在自有席位（`/login`、`/api/auth/*`、`/logout`、管理路由）上声明 `auth:'anonymous'`，在服务器支持时以 peer-aware 对象形式注册首页 fallback，并安装一个认证 provider，把有效的 `dsh_session` cookie 映射为**打标过的按会话 owner Peer**——于是匿名 `/api` 仍是 401、登出仍能吊销、dispatch-seam 守卫仍能看到每个浏览器调用的用户。线面 **226 → 264**（+38 / −1），重新分类为 **146 user / 117 admin / 1 host-internal**。alpha.1 当时**无法从 npm 启动**（`dsh-app-boot` 引用的 loader 导出未发布），覆盖依赖新的组合测试；真实 npm 运行时验证是在 0.3.20 的 alpha.2 上完成的。细节见 [`docs/adapt-dsh-0.2.3-alpha.1.md`](docs/adapt-dsh-0.2.3-alpha.1.md)。

0.3.18 是重钉到 DSH 0.2.2-rc.5 的**纯重钉版本**。rc.4 → rc.5 只有一处真实行为变化——按模型路由选择联网搜索供应商（`deepseek-official` / `deepseek-account` 路由继续用旧 Messages 搜索，其余路由用 `deepseek-search-api`，base bundle 不再固定 `searchProvider`）——但**没有改动任何 remote 标注源码**，因此线面**逐字节不变**，仍是 **226 个方法**（桶稳定在 140 user / 85 admin / 1 host-internal），所有挂载 seam 不变。已在真实 rc.5 npm 运行时下实测（登录墙接管入口、owner 225 / user 140 能力面、alice 访问管理路由 403）。细节见 [`docs/adapt-dsh-0.2.2-rc.5.md`](docs/adapt-dsh-0.2.2-rc.5.md)。

0.3.17 是重钉到 DSH 0.2.2-rc.4 的**纯重钉版本**。rc.3 → rc.4 只动了三个源文件（liveshare tunnel-worker 的 `ELECTRON_RUN_AS_NODE`、`llm-deepseek` 的内容安全拒答处理、`llm` 的一个错误常量），且都不是 remote 标注文件，因此线面**逐字节不变**，仍是 **226 个方法**（无需重新分类，桶稳定在 140 user / 85 admin / 1 host-internal），所有挂载 seam 不变。已在真实 rc.4 npm 运行时下实测（登录墙接管入口、owner 225 / user 140 能力面、alice 访问管理路由 403）。细节见 [`docs/adapt-dsh-0.2.2-rc.4.md`](docs/adapt-dsh-0.2.2-rc.4.md)。

0.3.16 重做了**主界面里的「用户管理」面板展示**——该面板原本是按设置面板那一列设计的，放进宽阔的主界面后就成了贴着左边缘、只有 720px 宽的一列卡片。现在面板按所处位置切换版式（`layout: 'main' | 'settings'`）：主界面是居中 1040px 的整页（页头 hero、账户总数 / 在线 / 已禁用 统计块，随后是四个带标题的块——带首字母头像列与细线行的账户列表、新建用户、访问白名单、以及把三个开关收成细分隔行的「登录与访问」）；「设置 → 用户管理」仍是紧凑卡片栈。纯客户端改动：服务端路由、持久化开关、主侧边栏的（反）注册逻辑均未变。

0.3.15 重做了 0.3.13/0.3.14 引入的**用户管理侧边栏显示**开关：开关改为控制**主界面左侧栏**的入口（该入口把用户管理作为整版面版块打开），不再是设置面板里的分节——「设置 → 用户管理」永久保留，作为回退路径。服务端面与 0.3.13 完全一致（`GET/POST /api/auth/admin/settings/sidebar`、`GET /api/auth/me` 的 `usersSidebarVisible`）；客户端改为在 `sidebar.panellist` 与 `main` 席位之间即时（反）注册，无需刷新。

0.3.14 是**纯重钉版本**：DSH 0.2.2-rc.2 → rc.3 之间插件挂载的所有 seam 均字节稳定，线面仅新增 1 个方法（`deepseekChatImport.limits`，对话归档导入器的上传限额探测——上游声明 owner-only，本插件按 user 放行）。已在 rc.3 运行时下实测验证（登录墙、owner 225 / user 140 的能力面切分）。

0.3.12 是**安全修复版本**，修复 [issue #11](https://github.com/islibaodong/dsh-login/issues/11)：流式方法（`workspace.follow` 工作区树、以及带 id 的 `session.page` 等调用）走 `/api/remote.mux` WebSocket，只拦 POST 的桥墙完全看不见——普通用户可枚举并切入他人的工作区。0.3.12 起插件内置 **dispatch-seam guard**：连接准入要求浏览器路径携带有效 dsh-login 会话（含 WebSocket upgrade），分发 seam 对每次浏览器调用逐用户把关——非 user 方法拒绝、id 参数过归属校验、`workspace.follow` 逐帧过滤。同时带上已合并的 PR #12 修复（DSH 0.2.2 登录后主页 400）与 CI 重写（Node 24 矩阵、dist 新鲜度闸门）。

### 兼容历史

| dsh-login | DSH | 说明 |
|-----------|-----|------|
| 0.4.1（源码已适配，未发布） | 0.4.0-alpha.1 + 0.3.x | **双线面重钉**：peer 精简为仅 0.3.x + 0.4.x 两段（`>=0.3.0-alpha.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0`，不再保留 0.3 以下区间；此前 0.4 预检会直接禁用插件）；线面 **326 → 335**（+19 / −10）；新增 `worktreeUi.*` 接管 `forgePanel.*` 的 worktree 生命周期，`session.page` 下架，`execHostOption.*` 新增 `connect`/`createWorkspace`/`watchHosts`，放行 `agentPresets.label`/`session.resumeQueue`/`userQuestions.holdTimeout`/`watchTimeout`/`workspace.checkResources`/`updateEnvironment`；0.4 三桶 **198 user / 136 admin / 1 host**，10 个下架方法作为 0.3 兼容条目保留（实际 205 / 139 / 1），同一构建同时服务 0.3.x 与 0.4.x；`agentPresets` 移出两段式 admin 拒绝表（混合命名空间）；devDeps 重钉到 0.4.0-alpha.1 并重生成 lockfile；全量 451/457（6 个 loopback-relay 环境失败）。细节见 [`docs/adapt-dsh-0.4.0-alpha.1.md`](docs/adapt-dsh-0.4.0-alpha.1.md) |
| 0.3.29（源码已适配，未发布） | 0.3.0-rc.1 | **线面重钉 + 重分类**：0.3.0 的 6 个 `dsh-*` peer 超出原 `<0.3.0-0` 上限、engines 下限抬到 `^24.22.3`，线面 **264 → 326**（+69 / −7）；`session.modelCatalog`/`initializeDefaultModel` 改名 `models.*`（issue #4 险些复发），`session.*WorkspacePath*`、`claudeCodeMods.pressBand/watchBand` 下架；新增 `deviceHub.*`、`connectors.*`、`execHostOption.*`、`officePreview.*`、`readAloud.*` 等，重分类为 **189 user / 136 admin / 1 host**。核心 seam（webserver 瀑布、authentication 注册表、dispatchRpc/openWireStream）经源码比对与 Node 24 真机验证均成立；0.3.0 的 device-hub 认证与 dsh-login provider 顺序兼容。全量 26 文件通过 / 2 文件失败（8 个全组合基线失败，与本次改动无关）。细节见 [`docs/adapt-dsh-0.3.0-rc.1.md`](docs/adapt-dsh-0.3.0-rc.1.md) |
| 0.3.20 | 0.2.3-alpha.2 | **根路由修复**：自 alpha.1 起核心占用了 `/`（`remote-connection` 精确路由：匿名访客拿到 401 连接卡片，已登录浏览器经 handler fallback 得到 404），dsh-login 改在 `webserver/request` 瀑布上接管 GET/HEAD `/` 并交给自己的登录墙；alpha.2 本身仅 vendor 变动（cordis 4.2 / schemastery 3.20 / loader 1.2 的 alpha，Node 下限 `^24.22.3 \|\| >=26.13.1`），线面仍为 264（146 / 117 / 1）；npm 上第一个可启动的 alpha；测试 315 |
| 0.3.19 | 0.2.3-alpha.1 | **准入架构重写**：逐路由 `auth` 规则（默认 `required`）、`webserver/authorize` bail、peer-aware 首页渲染、`connection.browserAuth`/`authorizeIndex` 改为 provider 注册表——dsh-login 给自己的席位声明 `anonymous`，并为 `/api` + `/api/remote.mux` mint 打标的按会话 Peer；线面 226 → 264（+38 / −1），桶 146 / 117 / 1；测试 311 |
| 0.3.18 | 0.2.2-rc.5 | 纯重钉：devDeps 重定向到 rc.5 元组线；该区间唯一的行为变化（按模型路由选择联网搜索供应商）不涉及 remote 标注源码，线面仍为 226（140 / 85 / 1），所有挂载 seam 字节稳定；测试 302 |
| 0.3.17 | 0.2.2-rc.4 | 纯重钉：devDeps 重定向到 rc.4 元组线；该区间不涉及 remote 标注源码，线面仍为 226（140 / 85 / 1），所有挂载 seam 字节稳定；测试 302 |
| 0.3.16 | 0.2.2-rc.3 | 「用户管理」面板按**主界面**重做版式（居中 1040px 整页列、统计块、四个带标题的块、开关改为细分隔行、头像列）；设置分区仍是卡片栈；纯客户端改动，服务端面不变；测试 302 |
| 0.3.15 | 0.2.2-rc.3 | 用户管理「侧边栏显示」改造：入口移到**主界面左侧栏**（设置面板保留固定回退入口）；服务端面与 0.3.13 一致；测试 299 |
| 0.3.14 | 0.2.2-rc.3 | 纯重钉：devDeps 重定向到 rc.3 元组线（线面 225 → 226，+`deepseekChatImport.limits`）；所有挂载 seam 字节稳定 |
| 0.3.13 | 0.2.2-rc.2 | 依赖重定向到 rc.2 元组线（线面 204 → 225，officeToPdf→officeKit）+ 用户管理「侧边栏显示」开关 |
| 0.3.12 | 0.2.2-rc.1 | issue #11 流式方法隔离修复 + PR #12 网关修复 |
| 0.3.11 | 0.2.2-rc.1 | 依赖重定向到 rc.1 元组线（vendor 稳定版） |
| 0.3.10 | 0.2.2-alpha.3 | 线面重钉 199 → 204（schedule CRUD 拆分、forge 评审面） |
| 0.3.9 | 0.2.1-rc.5 | issue #10：launch token 不再暴露给远程客户端 |
| 0.3.8 | 0.2.2-alpha.2 | 线面 146 → 199（forge 面板、会话观察、CUA、liveshareShares） |
| 0.3.7 | 0.2.1-rc.3 | 上游纯客户端 UI 版本，适配面零影响 |
| 0.3.6 | 0.2.1-rc.2 | issue #4：按真实线面重推放行清单 |

更早版本见 [Releases 页面](https://github.com/islibaodong/dsh-login/releases)。

### 上游多用户观察

上游 DSH 仍**没有原生用户账号**——没有用户存储、没有登录、没有身份 UI。0.2.1 → 0.2.3 之间上游加的是面向非 owner Peer 的只授权 RBAC 引擎（`packages/api/remote-access`）与多主体连接机制；它不拦 owner 主体，而 dsh-login 用户全部以 owner 主体抵达。**0.2.3-alpha.2 只是确认了这个形状**（对该 tag 全量 grep `multi.?user|multiuser|role.?based|rbac` 仅两处命中：`remote-access` 的说明段与 `apps/desktop` 里的 NSIS `initMultiUser` 安装器宏）：`PrincipalMap` 只声明 `owner` 一种主体，所有自带 provider 都 mint owner Peer，生产环境唯一的非 owner 类型仍是 LiveShare 的 `share-viewer`，策略引擎只在 `principal.kind !== 'owner'` 时被查询。dsh-login 仍是账号/认证层。
- **普通用户只能使用会话功能。** 在 option A 下 `/api` 由原生 `connection`/`api-gateway` 持有并按 agent 键控；按用户隔离由三道 seam 组成——前两道随插件内置、默认生效：
  1. **桥墙方法门 + 响应收窄（`apiBridgeAuth`）**——普通用户的 POST 分发只放行 `USER_ALLOWED` 白名单方法，白名单外直接拒绝（`quietDenials` 默认开时回 wire 正确的 forbidden envelope，否则 403）；`session.list`/`session.search`/`workspace.list` 响应收窄为仅含自己拥有的会话/工作区；
  2. **dispatch-seam 守卫（0.3.12 起内置，自动生效——修复 [issue #11](https://github.com/islibaodong/dsh-login/issues/11)）**——连接准入要求浏览器路径携带有效 dsh-login 会话（含 `/api/remote.mux` WebSocket upgrade），并把 dsh-login 身份打标到每个浏览器 peer；分发 seam（`dispatchRpc`/`openWireStream`）随后对每次浏览器调用逐用户把关：非 user 方法拒绝、全部 id 参数（`sessionId`/`workspaceId`/`agentId`/…）过归属校验、`workspace.follow` 流逐帧过滤（镜像上游 per-principal 语义：baseline 收窄、delivered 集合记账、可见性丢失 replace 重同步、未知帧 fail-closed）。未打标 peer（launch-token CLI/SDK、宿主内部调用）保持上游原语义。
  3. **REMOTE 层守卫（`wrapRemoteGateway`，导出、可选）**——面向部署方的组合原语，包装网关公开 API（见 [`docs/compose-guard.md`](docs/compose-guard.md)）；0.3.12 起内置守卫已覆盖浏览器流量，组合它属于额外的纵深防御。
  其余一律禁止：
  - 物理层允许清单：面向用户的线方法面（`USER_ALLOWED`，DSH 0.2.3-alpha.2 实际暴露的 264 个方法中的 158 个）——`session.*`（prompt/page/modelCatalog/selectModel/fork/attachment、events/observe/state 族等）、`workspace.*`、`goals.*`、`subagents.*`、`terminal.*`、`job.*`、只读 `workspaceFiles.*`/`officeKit.*` 文档预览、`llm.*` 模型选择读取、`skills.list`、`commands.*`、`directoryPicker.*`、`schedule.*`、`speech.*`、`userQuestions.*`、`messageFeedback.*`、`sessionFeedback.record`、`fileUploads.upload`、`fileReferences.list`、`permissionPresets.catalog`/`set`、`sessionStatus.mark`/`follow`、`productAnalytics.*`、`cotTranslation.*`、`sessionReferenceResolver.candidates`、`remoteAccess.follow` 授权流，以及按会话的 forge 面（`forgePanel.*`、`toolResults.watch`、`actionCards.act`、`pluginRecommendations.describe`）；其他任何线上方法都会被拒绝。清单对 wire 面是穷尽的：上游改名或新增方法而没分类时，`tests/wire-surface.spec.ts` 会失败（见 [`docs/adapt-dsh-0.2.1-rc.2-issue-4.md`](docs/adapt-dsh-0.2.1-rc.2-issue-4.md)）
  - **Cordis 工作台（`dynamicCordisRunner.*`，0.3.29 起对普通用户放行）：** 该命名空间可在浏览器里定义并运行宿主侧插件代码，上游把它归为 owner/管理面。dsh-login 自 0.3.29 起把全部 12 个 `dynamicCordisRunner.*` 方法从 `ADMIN_ONLY_METHODS` 移入 `USER_ALLOWED`，并同步从 `remote-guard` 的 `ADMIN_ONLY_NAMESPACES` 移除——这样内置的 Cordis 面板在普通用户会话中启动时，不再因 `inventory`/`syncInspectManifest` 探测而在控制台刷 `forbidden: not permitted for this user`。**安全权衡：所有已登录用户都获得在宿主上运行插件代码的能力**（白名单是全局的、不区分用户）。只在「所有登录用户都是可信操作者」的部署里保留此放行；否则应回退这段改动（把方法移回 admin 清单，并把该 UI 包加入 `ADMIN_ONLY_UI_PLUGINS` 以隐藏面板）。其余管理面（`credentials.*`、`settings.*`、`pluginManager.*`、`account.*` 等）仍然关闭。
  - 管理员专属域（`ADMIN_ONLY_METHODS`，105 个）：`credentials.*`、`settings.*`、`agentPresets.*`、原生插件管理器（`pluginManager.*`、`pluginMarket.*`、`pluginRegistryProbe.*`、`pluginInventory.*`）、`claudeCodeMods.*`、整个 `account.*` 命名空间（唯一的进程级上游 DeepSeek Platform 授权）、CUA 同意（`cuaAccess.*`）、`schedule.deleteInactive`、`liveshareShares.*` 分享管理面，以及 0.2.3 新增的「动到宿主级凭据或实时插件图」的方法——22 个按 URL 寻址的 `forgePanel.review*`（宿主 forge 凭据可合并任意 PR）、`connectorAccounts.*`、`remoteConnection.*`、`pluginEvents.follow`
  - 宿主内部：`workspace.initializeDefault`（首次使用的内部管线，对用户拒绝且从不对外通告）
  - 未知方法（不在本版本 wire 面上）会在宿主日志里按方法名报一次并带上目标版本，于是上游改名留下的是诊断信息而不是用户侧的静默拒绝——用 `node scripts/dump-wire-surface.mjs` 从 checkout 重新生成 `src/api-filter.ts`
  - 工作区级变更按 `workspaceId` 所有权守卫：普通用户只能对「含自己会话」的工作区执行 `rename`/`delete`/`insertBefore`，`create` 只能落在自己的沙箱目录（`workspaceRoot/<username>`）内——既动不了他人的工作区，也不能把工作区指向任意宿主目录
  - 物理层 `session.export` 通道（目标在查询字符串中、不走信封）在通道层按所有权校验
  - 流式：`workspace.follow` 帧在 dispatch seam 逐用户过滤（见上）——用户看到的工作区树永不包含他人的工作区或 sessionId
- **整 UI 角色门（`uiRoleGate`，默认开）：** 普通会话的页面在返回前会过滤客户端引导图（`window.__DSH_BOOT__`）——命中 `ADMIN_ONLY_UI_PLUGINS` 拒绝清单的条目不再挂载。仅是展示层：安全边界仍是 `/api` 放行面；管理员拿到完整图；意外形状 fail-open。粒度只到包——隐藏放行包内部的某个 slot 不在范围内；自行注册精确路由（如 `/api/pet/pets`）的插件也不在桥墙可拦截范围内。当前只有 admin / 普通用户两档；扩展为任意角色的可行性评估见 [`docs/role-based-ui-gating.md`](docs/role-based-ui-gating.md)——无需上游改动即可实现，但必须由同一份角色策略同时驱动三条拦截缝。0.2.3-alpha.2 下两条缝形状未变：`webserver/index-inject` 拿到准入 peer 与可变的新表（仅首帧渲染），`clientModules.graphFor(principal)` 仍是唯一能扛住 HMR 重发的过滤点——entries 与 batches 必须一起裁剪；新的 `webserver/authorize` bail 只看请求、没有已解析主体，无法做角色门。（0.3.20 教训：自 alpha.1 起核心先占用了精确 `/` 路由，入口本身要在 `webserver/request` 瀑布上抢回，见「架构说明」。）
- **默认用户工作空间（`defaultWorkspace`，默认开启）：** 非管理员首次经 `/api` 访问时，自动为其供给一个按用户名隔离的默认工作区——`mkdir` 其沙箱目录（`workspaceRoot/<username>`，默认 `<DSH_HOME>/workspaces/<username>`；可从 dsh-storage-db 的 `sharedWorkspaceRoot` 读取共享路径）→ 注册进 durable workspace registry → 附加一个会话（`sessions.create({ workspaceId })`，群组归属）并记入所有权索引，使工作区立即在 `session.list`/`workspace.follow` 对用户可见、可直接开聊。该沙箱目录即该用户首个会话的工作目录（上游 `session.create` 以 `workspace.path` 作为 cwd）。自 0.3.29 起沙箱以 `0700` 创建；目录已存在但不可写时会尝试 `chmod 0700` 修正后复验，修不了则按 best-effort 下次请求再试；共享根配置读取（`.dsh-storage-db.json`）改为 fail-safe——权限位过宽/路径无效/不可访问都只告警并回退到 `<DSH_HOME>/workspaces`，不再让整个插件启动失败。这让非管理员在公网/FRP 部署下不会一开始就没有工作区可用；自 0.3.6 起原生目录选择器（`directoryPicker.*`）对他也放行，而 `workspace.create` 仍被限制在其沙箱内。管理员可在「设置 → 用户管理」通过「默认用户工作空间」开关实时开/关（持久化于 `<dataDir>/settings.json`，即时生效，无需重启）；关闭不影响已存在的工作区。供给幂等（每用户每进程一次）、best-effort（失败不阻断请求）。
- **远程访问兼容（`remoteWebUiCompat`，默认开启）：** 不改动社区常用插件 `@linxin666/dsh-remote-web-ui`。该插件的 `/remote` 设备配对门槛会在非回环（公网 frp）访问时，对桌面端（模型对话框、历史、写作区）返回 401——这与 dsh-login 本身正常的 `/api` 鉴权无关。开启本项时，dsh-login 会把 remote-web-ui 的 `enabled` 写为 `true`（这正是让它挂载宿主路由 `/remote`、`/api/pair/*` 的关键；否则服务端什么都不响应，客户端会回落到死掉的 `/remote` 405 墙）并把 `requirePairingForLan` 写为 `false`（**实时、settings 驱动**、每次请求重读），使非回环访问走 dsh-login 用 `dsh_session` cookie 鉴权的 `/api` 通道；同时若配置了 `remoteWebUiPublicBaseUrl`，会一并写入 `publicBaseUrl`——公网 frp/隧道场景必须设置，否则 remote-web-ui 基于 Host 头的 `/api/pair/*` 围栏会拒绝公网来源（浏览器在 `/api/pair/status` 得到 403，客户端仍回落 `/remote`）。未安装 remote-web-ui 时本项无效果；管理员可在「设置 → 用户管理」的「远程访问兼容」开关实时开/关（持久化、即时生效）。注意：`remoteWebUiCompat` 默认开启意味着所有「dsh-login + remote-web-ui」部署的配对门槛都默认关闭——这是预期的，因为 dsh-login 自己的 `/api` 鉴权仍在其前面。
- **`/api` 桥鉴权墙（`apiBridgeAuth`，默认开启；DSH ≥ 0.1.6-alpha.2）：** 在上游的 `connection/request` 钩子上，dsh-login 对**未携带有效 `dsh_session` 的桥接 `/api` 请求直接回 401**——注销/过期/吊销会话后，即使浏览器仍持有 connection 行的进程级浏览器 cookie，也无法继续调用 `/api`。对已认证的普通用户，桥墙继续做方法级强制（见上文两层模型）并在请求/响应两侧保温所有权索引：记录经 `session.create`/`session.fork`/`workspace.create` 产生的新资源（含管理员创建——record-only，不限制管理员请求），过滤普通用户的 list 响应，并在需要时触发默认工作区供给。插件自有精确路由（`/api/auth/*`、remote-web-ui 的 `/api/pair/*` 配对）不经过桥，登录前照常可用；Remote 流 mux 的 WebSocket 升级仍由上游的 Host/Origin + 浏览器鉴权围栏把关（上游没有提供逐请求钩子）。仅当有无法携带 `dsh_session` cookie 的客户端需要直连桥时才关闭本项——例如 remote-web-ui 的 `/remote` 配对设备通道会在服务端重新发起请求且不带该 cookie（配对凭证在设计上就是绕开 dsh-login 用户模型的完全控制凭据）。DSH < 0.1.6-alpha.2 时该钩子不存在，本项是无害的空操作。
- **管理员可见可做一切：** 不受限的 API 访问、所有会话/工作区可见，以及「设置 → 用户管理」设置分区。
- **登出：** 设置面板的「用户管理/账户」分区为每个用户提供登出入口（POST `/api/auth/logout` → `/login`）；`GET /logout` 可作为普通链接使用。
- **管理员用户管理（设置 → 用户管理）：** 通过浏览器 bundle 内置在 GUI 设置面板中，无独立页面。其中有一张「访问白名单 / Trusted Hosts」卡片列出 `/api` 白名单（自动学习 + 手动添加），支持增删；删除立即生效。「默认用户工作空间」开关实时开/关默认工作区供给（持久化、无需重启），「远程访问兼容」开关实时开/关 remote-web-ui 配对绕过，「侧边栏显示」开关实时显示/隐藏主页面左侧边栏的「用户管理」入口（持久化、即时生效、无需刷新），「局域网访问」开关把 `webserver.host` 写进当前 profile 的 `cordis.patch.yml` 并热重载（优先 `0.0.0.0`，内核拒绝通配时改绑本机局域网 IP，同时由插件在 `127.0.0.1` 做回环转发保持本机地址可用；关闭即停掉转发并还原继承绑定）。用户列表显示每个账号的最后登录时间（每次成功登录时落盘；功能上线后从未登录过的账号显示「从未登录」）、在线会话数与禁用标记；每行提供重置密码、禁用/启用、删除操作（单行右对齐不换行）。普通用户则得到「账户」分区（身份信息 + 登出入口）。面板样式全部走框架的 `--dsw-alias-*` 主题令牌，自动跟随应用皮肤（浅色/深色）。
- **侧边栏显示开关（侧边栏显示，默认开启）：** 面向管理员的全局开关，控制主页面左侧边栏是否显示「用户管理」入口——点击入口将用户管理作为整页面板打开（`sidebar.panellist` 图标条目 + `main` 席位，仅管理员注册）。开关切换时条目实时注册/注销，侧边栏即时跟随、无需刷新。设置面板中的「设置 → 用户管理」分区始终存在、不受该开关影响——入口隐藏时开关永远可达。普通用户不受影响。

## 数据位置

| 数据 | 位置 |
|------|------|
| 用户账号（scrypt 哈希） | DSH 凭据系统，引用 `${password}_USERS`（默认 `DSH_LOGIN_PASSWORD_USERS`） |
| 会话→用户所有权索引 | `<DSH_HOME>/.dsh-login/ownership.json`（可用 `dataDir` 配置；`DSH_HOME` 环境变量或 `~/.dsh`） |
| 自动学习 / 管理员白名单 | `<DSH_HOME>/.dsh-login/trusted-hosts.json`（可用 `dataDir` 配置） |
| 默认用户工作空间开关 | `<DSH_HOME>/.dsh-login/settings.json`（可用 `dataDir` 配置） |
| 远程访问兼容开关 | `<DSH_HOME>/.dsh-login/settings-remote-web-ui.json`（可用 `dataDir` 配置） |
| 侧边栏显示开关（主侧边栏入口） | `<DSH_HOME>/.dsh-login/settings-sidebar.json`（可用 `dataDir` 配置） |
| 局域网访问开关（绑定地址） | 当前 profile 的 `cordis.patch.yml` 里的 `webserver` 行（经原生 `configEditor` 写入） |
| 回环转发（运行时） | 不落盘：绑局域网 IP 时监听 `127.0.0.1:<webserver 端口>` 并转发到局域网地址，关闭开关或插件卸载即释放 |
| 登录会话 | `<DSH_HOME>/.dsh-login/sessions.json`（0o600；跨重启存续，TTL 过期的自动剔除） |

## `/api` 集成（option A，DSH ≥ 0.1.5-alpha.1）

DSH ≥ 0.1.5-alpha.1 下 dsh-login **不再接管 `/api` 通道**：`cordis.patch.yml` 让自带的 `connection` 行保持启用，`dsh-client-connection` + `api-remotes`/`api-gateway` 持有 `/api` 传输与实时 Remote 流。dsh-login 在这些原生栈之上组成自己的按用户层（详见 [`docs/adapt-dsh-0.1.5.md`](docs/adapt-dsh-0.1.5.md) 与验收清单 [`docs/verify-option-A.md`](docs/verify-option-A.md)）：登录墙占据 fallback 席位并通过原生 `serveStatic` 提供静态服务，同时安装认证 provider，把有效的 `dsh_session` cookie 映射为各自打标的 owner `Peer`，让浏览器拿到其上游 `/api` 身份（0.2.2-rc.5 上该 provider 是增量式的、首页仍由 `connection.authorizeIndex` 铸造；DSH ≥ 0.2.3-alpha.1 上 `connection.authentication` 注册表是唯一入口——`browserAuth` / `authorizeIndex` 接口已删除，首页由准入 peer 渲染）。旧的 `src/connection.ts` 通道接管及其基于 `dsh-host-apiproxy` 的按用户 `ApiProxy` 已被移除。0.3.12 起按用户会话/工作区隔离由插件内置的 **dispatch-seam 守卫**自动执行（准入打标 + 逐用户分发把关 + `workspace.follow` 逐帧过滤），无需部署侧组合。REMOTE 层守卫（`wrapRemoteGateway` + `createRemoteIsolation`，及发布 `dshLoginOwnership` 服务的 `composeDshLoginGuard` 胶水）仍从宿主 bundle 导出，作为可选的部署侧组合；见 [`docs/compose-guard.md`](docs/compose-guard.md)。

**主机信任按请求实时求值。** 围栏不再用静态列表，而是一组去重后的「有效集」——web runtime 的 LAN 字面量 + `trustedHosts` + 持久化白名单（`src/hosts.ts`）。每次成功登录/setup 都会自动学习请求 Host（受 `autoTrustHosts` 控制，默认开启），因此经 frp/隧道访问的公网主机**登录一次即被信任**；已学习的主机立即生效、删除后无需重启即失效。

客户端侧，本包自带一个独立的 `dsh.client`（`dist/client.js`，由 `scripts/build-client.mjs` 生成）：一个 `__ModuleLoader__.load({ id:"@islibaodong/dsh-login", factory })` 注册，应用 `src/settings-panel.client.js` 并注册「设置 → 用户管理/账户」分区（样式走框架 `--dsw-alias-*` 主题令牌；`dsh.client.inject` 列举 `@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-client-locale`）。不再重打上游 connection 客户端。重新生成：

```bash
npm run build:client   # node scripts/build-client.mjs
```

## 外部登录信息接口（方案 A）

`authApiUrl` 非空时，`POST /api/auth/login` 不再比对本地 scrypt 账号，而是由**服务端**调用该接口取回 `{ username, isAdmin }`，成功后照常创建本地 `dsh_session` 会话；接口不可达、返回非 2xx 或响应缺少用户名时返回 `401 { error: 'external authentication failed', redirectUrl }`，登录页据此跳转，未登录的页面请求也由网关 302 到该地址。`authApiUrl` 为空时行为与原来完全一致，可随时回滚。

```yaml
authApiUrl: '/webapi/api/v1/dsh/auth/status'  # 默认同站路径；空 = 本地用户库校验
localAuth: false                                      # 默认 false：走外部接口验证；true = 跳过外部接口，直接走本地用户库校验
authApiMethod: 'POST'                                 # POST（JSON body）或 GET（query）
authApiToken: ''                                      # 非空时附加 Authorization: Bearer <token>
authApiForwardHeaders: []                             # 透传浏览器头，如 ['authorization']
authApiTimeoutMs: 5000
authApiUserField: 'username'                          # 支持点路径，如 data.user.name
authApiAdminField: 'isAdmin'                          # 布尔直接采用，否则按 adminRoles 匹配
authApiAdminRoles: ['admin']
loginRedirectUrl: 'http://localhost:5173/databuff/'     # 默认外部登录页；空 = 内置 /login
authApiCookieMode: true                                # 默认开启：嵌入 Cookie 模式，不走登录表单；false = 表单模式
authApiCheckMethod: 'GET'                              # Cookie 模式的校验方法（GET/POST）
```

### 环境变量覆盖（不用改 cordis.yml）

`src/env-config.ts` 在插件启动时用 `DSH_LOGIN_*` 环境变量覆盖上面的配置，**优先级高于 cordis.yml**。改完只需重启 DSH，不用重新构建插件。变量显式设为空串表示"覆盖为空"——例如 `DSH_LOGIN_AUTH_API_URL=''` 会关掉外部模式、回到本地用户库校验。

| 环境变量 | 对应配置 | 说明 |
|---|---|---|
| `DSH_LOGIN_AUTH_API_URL` | `authApiUrl` | 默认 `/webapi/api/v1/dsh/auth/status`；相对路径按请求 Host 解析；空串 = 本地校验 |
| `DSH_LOGIN_LOCAL_AUTH` | `localAuth` | 默认 `false`；`true` = 跳过外部接口，直接走本地用户库验证与内置 `/login`（忽略 `loginRedirectUrl`） |
| `DSH_LOGIN_AUTH_API_METHOD` | `authApiMethod` | 表单模式方法（POST/GET） |
| `DSH_LOGIN_AUTH_API_TOKEN` | `authApiToken` | Bearer token，原样使用不 trim |
| `DSH_LOGIN_AUTH_API_FORWARD_HEADERS` | `authApiForwardHeaders` | 逗号分隔；空串 = 清空 |
| `DSH_LOGIN_AUTH_API_TIMEOUT_MS` | `authApiTimeoutMs` | 正整数；非法值忽略并保留配置值 |
| `DSH_LOGIN_AUTH_API_USER_FIELD` | `authApiUserField` | 用户名字段路径 |
| `DSH_LOGIN_AUTH_API_ADMIN_FIELD` | `authApiAdminField` | 管理员字段路径 |
| `DSH_LOGIN_AUTH_API_ADMIN_ROLES` | `authApiAdminRoles` | 逗号分隔；空串 = 清空 |
| `DSH_LOGIN_AUTH_API_COOKIE_MODE` | `authApiCookieMode` | 默认 `true`；`true/false`、`1/0`、`yes/no`、`on/off` |
| `DSH_LOGIN_AUTH_API_CHECK_METHOD` | `authApiCheckMethod` | Cookie 模式方法（GET/POST） |
| `DSH_LOGIN_AUTH_API_REALTIME_CHECK` | `authApiRealtimeCheck` | 默认 `true`；每次渲染 index 都用外部接口刷新 isAdmin |
| `DSH_LOGIN_AUTH_API_FAIL_CLOSED` | `authApiFailClosed` | 默认 `true`；接口失败一律按普通用户 |
| `DSH_LOGIN_LOGIN_REDIRECT_URL` | `loginRedirectUrl` | 失败跳转地址，默认 `http://localhost:5173/databuff/`；空串 = 内置 `/login` |
| `DSH_LOGIN_WEB_BASE_PATH` | `webBasePath` | DSH 挂载前缀，如 `/dsh`；空串 = 站点根路径。非空时页面注入 `window.__DSH_LOGIN_BASE__`，所有客户端请求与登录跳转自动带前缀 |

### Cookie 模式（外部系统嵌入，不走登录界面）

`authApiCookieMode` 默认开启。开启时，网关发现请求没有本地 `dsh_session`，就把**浏览器的 Cookie 头透传**给 `authApiUrl`（方法取 `authApiCheckMethod`，默认 GET），由你的接口判断当前访客是否已登录。响应格式与表单模式相同：2xx + JSON，至少包含用户名字段（默认 `username`，支持点路径），管理员字段按 `authApiAdminField` / `authApiAdminRoles` 判定。

校验成功：立即创建本地会话、在页面响应上写入 `dsh_session` Cookie 并正常提供页面；后续请求只看本地会话，**不再调用外部接口**。同时把该身份**自动登记到账号列表**（标记为「外部」、用不可知的随机密码哈希、无法走本地密码登录），管理面板的在线状态由本地会话数实时统计。校验失败、接口不可达、非 2xx 或缺少用户名：302 到 `loginRedirectUrl`，不下发 Cookie。

未登录判定：响应 HTTP 401/403、或用户名字段缺失/为空/非字符串，都算**明确未登录**；登录状态只看用户名字段，响应里的 `authenticated` 等其他布尔字段不参与判断（仓库配套的 `DshAuthController` 里 `authenticated` 表示「是否开启认证」的开关，与访客是否登录无关）。实时校验（`authApiRealtimeCheck`）时即使浏览器还持有有效的本地 `dsh_session`，明确未登录也会撤销该会话、清掉 `dsh_session` Cookie 并 302 到登录页；只有网络错误、超时、5xx、非法 JSON 等“接口不可达”才按 `authApiFailClosed` 降级处理（默认降为普通用户继续渲染，不会踢回登录页）。

浏览器标记：页面渲染时，网关按本地会话的 `isAdmin` 在 `</head>` 前注入同步脚本——管理员写入 `localStorage.dsh_admin = "zmzAdmin"`，普通用户执行 `removeItem("dsh_admin")` 清除旧值。该标记只供前端识别角色，真正的权限判定始终以服务端会话为准。

注意：`cookie` 头在 Cookie 模式下总是透传，`authApiForwardHeaders` 可追加其他头（如 SSO token）。若 DSH 与外部系统不在同一域，必须保证该 Cookie 会随 DSH 页面请求到达 DSH 服务端（同父域或同域反向代理），否则接口拿不到它。

约定与注意：

- `authApiUrl` 默认已是同站路径 `/webapi/api/v1/dsh/auth/status`、`authApiCookieMode` 默认 `true`，即**默认启用外部接口 + Cookie 模式**。若你的部署没有这个端点，必须显式设置 `DSH_LOGIN_AUTH_API_URL`，或把它设为空串回到本地用户库校验；要走内置登录表单则设 `DSH_LOGIN_AUTH_API_COOKIE_MODE=false`。
- 若只想让本地用户直接登录使用（保留默认外部接口配置不动），设 `localAuth: true` 或环境变量 `DSH_LOGIN_LOCAL_AUTH=true`：插件会完全跳过外部认证接口，`/login` 显示内置登录表单（无本地用户时为初始化表单），`/api/auth/login` 直接校验本地用户库密码，未登录请求也跳内置 `/login` 而不跳 `loginRedirectUrl`。
- 接口只在服务端调用，`authApiToken` 与浏览器凭证不会下发到客户端；期望响应形如 `{"username":"alice","isAdmin":true}`，管理员也可由 `role` / `roles` 字段表达（值命中 `authApiAdminRoles` 即为管理员）。
- 外部用户名会被规范成 `[A-Za-z0-9_-]{1,32}`（邮箱等非安全名附 8 位 sha256 后缀），因为所有权索引与默认工作区目录都拿它当键。
- 外部模式下首次初始化 `/api/auth/setup` 返回 403，账号由外部系统管理。校验通过的用户会自动出现在「设置 → 用户管理」列表中，带「外部」标记和最后登录时间；在线状态按有效 `dsh_session` 数实时统计（离线/在线 ×n）。同名本地账号不会被劫持（密码与角色保持原样）。
- 外部账号在面板中「禁用」后会立即失效：本地会话被吊销，后续校验也会被拒（fail-closed）。删除同理。但已发放的会话到期前若未走校验仍有效；需要即时吊销请禁用/删除用户或缩短 `sessionTtl`。
- `loginRedirectUrl` 默认 `http://localhost:5173/databuff/`（外部系统登录页）。这台机器之外的访客打开时会跳到**他自己机器上**的 localhost:5173，生产部署务必用环境变量 `DSH_LOGIN_LOGIN_REDIRECT_URL` 改成真实域名/地址。
- 若 `loginRedirectUrl` 在另一个域，注意 `dsh_session` 的 `SameSite=Strict` 会让跨域跳回后的首个请求不带 Cookie；建议同域部署或加同域回跳中转页。不要把 `loginRedirectUrl` 指回 `/login` 本身，否则会形成重定向环。

## 插件 API（给其他插件调用）

dsh-login 通过两条通道向其他 DSH 插件暴露当前访客的登录态，判定口径统一：

| 通道 | 面向 | 入口 |
|------|------|------|
| Cordis 服务 | 插件服务端 | `ctx.get('dshLoginAuth')`（`version: 1`） |
| HTTP API | 插件前端 / 浏览器脚本 | `/api/dsh-login/v1/*`（同源，自动带 Cookie） |

**身份结构**：`{ username, isAdmin, roles, source }`。权限判定仍以 `isAdmin` 为准；`roles` 透传外部认证接口返回的 `role` / `roles` 字段（去重，最多 32 个，单个最长 64 字符），未提供时按 `isAdmin` 派生为 `["admin"]` / `["user"]`；`source` 为 `local`（本地会话）或 `external`（外部实时校验）。

**Cordis 服务** `ctx.get('dshLoginAuth')`（在请求处理时惰性获取，不要求 `inject` 顺序；用 `typeof svc.whoami === 'function'` 做兼容探测）：

- `version`：`1`
- `authenticate(headers)`：原有行为，仅按 `dsh_session` 校验，返回 `{ username, isAdmin }` 或 `undefined`
- `resolveIdentity(headers)`：原有行为，管理员会话直接返回，否则实时调外部认证接口（返回基础身份，不含 `roles`）
- `whoami(headers)`：完整登录态，永不抛错，返回 `{ state, authenticated, verified, user, expiresAt?, checkedAt, reason? }`
- `isAdmin(headers)`：`Promise<boolean>`，等价于 `whoami` 结果中 `user.isAdmin === true`

**HTTP API**（exact 路由 + 匿名可达，只读 GET；响应带 `Cache-Control: no-store`、`Vary: Cookie`；非 GET 返回 405）：

- `GET /api/dsh-login/v1/session`：永远返回 200（匿名也不会 302/401），响应体为 `{ apiVersion: 1, state, authenticated, verified, user, expiresAt?, checkedAt, reason? }`
- `GET /api/dsh-login/v1/capabilities`：同上字段 + `capabilities`（当前身份可用的 `methods` / `domains` / `uiPlugins`；未登录或不可判定时为 `null`）

`state` 为三态：`authenticated`（已登录）、`anonymous`（明确未登录）、`unavailable`（无本地会话且外部接口不可达，无法判定）。`reason` 取值：`no-session`、`external-unauthenticated`、`external-unavailable`。

**判定口径**：

- 配置了外部认证接口时，**每次调用都实时请求外部接口**（不缓存），外部结果即事实来源。外部明确未登录（HTTP 401/403 或用户名为空）→ `state: "anonymous"`，即使浏览器还持有旧的 `dsh_session` 也如实报告匿名。
- 外部接口不可达（网络错误、超时、5xx、非法 JSON）：有本地 `dsh_session` 则降级返回本地身份（`state: "authenticated"`、`verified: false`、`reason: "external-unavailable"`）；没有本地会话则 `state: "unavailable"`。
- 未配置外部接口（纯本地用户库模式）时只看本地会话：命中为 `authenticated`，否则 `anonymous`（`reason: "no-session"`），均 `verified: true`。
- 响应示例：

```json
{
  "apiVersion": 1,
  "state": "authenticated",
  "authenticated": true,
  "verified": true,
  "user": { "username": "alice", "isAdmin": false, "roles": ["operations"], "source": "external" },
  "checkedAt": 1797500000000
}
```

- 现有 `/api/auth/me`、`/api/auth/capabilities` 与 `dshLoginAuth.authenticate` / `resolveIdentity` 保持不变，新接口只做加法；响应绝不下发 `dsh_session`、外部 Cookie 或密码相关字段。
- 本 API 只提供身份查询（只读），不改变任何授权边界，也不提供登录/登出/用户管理写操作（继续走 `/api/auth/*`）。

## 安全说明

### 网关保护范围

| 资产 | 保护方式 |
|------|----------|
| 页面导航 (`/`) | 未认证时 302 重定向到 `loginRedirectUrl`（默认 `http://localhost:5173/databuff/`；设为空串则为 `/login`） |
| 静态资源 (`/assets/*.js`、`.css` 等) | 同样的网关检查 |
| SPA 路由 (`/conversations`、`/settings` 等) | 同样的网关检查 |

**进程 launch token 绝不会到达远程客户端（issue #10）。** 核心为每个进程铸造一个随机 launch token；`dsh web` 只把 `/?token=…` URL 打印在**本地控制台**，该令牌既用于铸造浏览器 Cookie，也是 `GET /connect` 兑换 owner 主体 API 凭据的凭据。早期版本通过把浏览器 302 到 `/?token=<launchToken>` 来引导新设备，这会把令牌暴露给远程客户端（Location 头 → 浏览器历史、代理访问日志）——dsh-login 0.3.9 改为在服务端完成同样的交换，直接带着铸造好的 Cookie 返回 index，令牌从此不出现在线路上。因此远程用户无法再经由 dsh-login 触达 owner 凭据；令牌保持为仅本地控制台可知的秘密，与上游的交付方式一致。

### 桥墙保护范围

| 资产 | 保护方式 |
|------|----------|
| API 请求 (`/api/*`) | `isTrustedApiRequest` 主机信任检查 **加上** 有效 `dsh_session` Cookie（缺失则 401）；普通用户白名单外 POST 方法被拒（`quietDenials` 时回 wire 正确的 forbidden envelope，否则 403）；`session.list`/`session.search`/`workspace.list` 响应收窄为拥有的会话 |
| WebSocket (`/api/remote.mux`) | 升级时主机信任 + 浏览器鉴权检查（上游围栏）；0.3.12 起 dispatch-seam 守卫同样在升级时要求有效 `dsh_session`，并对 `workspace.follow` 帧逐用户过滤 |

### 公网暴露建议

1. 开启 `autoTrustHosts`（默认）时，任何成功登录都会把请求 Host 学进白名单（`/api/auth/admin/hosts`，可在「设置 → 用户管理」管理），于是 frp/隧道主机登录一次即被信任，无需手改 `trustedHosts`。如需只接受回环 + 显式 `trustedHosts`，把它设为 `false`
2. 在 DSH 前部署反向代理（nginx/caddy）进行 TLS 终结
3. 网关 Cookie 为 `SameSite=Strict`，可防止针对登录/登出端点的 CSRF 攻击

**排障：公网普通用户"无法添加工作区"？**

几乎从不是 Host 白名单问题（`autoTrustHosts` 已自动学习，登录能通）。0.3.6 起原生目录选择器（`directoryPicker.*`）已对普通用户放行，且 `workspace.create` 限制在调用者沙箱（`workspaceRoot/<username>`）内，原生添加工作区流程可用；`defaultWorkspace`（默认开）也会在首次 `/api` 访问时预置隔离沙箱。若当前版本仍返回 `not permitted for this user`，说明该方法不在本版本 wire 面上：看宿主日志里每个方法只报一次的 `dsh-login: /api/<method> was denied …`（其中带目标 DSH 版本），再用 `node scripts/dump-wire-surface.mjs` 重新同步。
- 若 0.3.7+ 仍返回 `not permitted for this user`，说明该方法不在本版本 wire 面上：看宿主日志里每个方法只报一次的 `dsh-login: /api/<method> was denied …`（其中带目标 DSH 版本），再用 `node scripts/dump-wire-surface.mjs` 重新同步。

## 架构说明：fallback vs prefix /

网关使用 `registerFallback()` 而非 `register({ kind: 'prefix', path: '/' })`，因为 DSH WebServer 的前缀匹配逻辑检查 `pathname.startsWith(prefix + '/')`。当 prefix 为 `/` 时，拼接结果为 `//`，而正常路径不会以 `//` 开头——所以 `prefix /` 路由只能精确匹配 `/` 这一个路径。fallback 处理器能捕获所有未被命名路由匹配的请求，这才是认证网关所需的 catch-all 行为。

WebServer 只有一个 fallback 席位。dsh-web-app 的 `web-runtime` 行会无条件挂载 frontend-static 占据它，因此使用 `dsh-login` 时必须禁用 `web-runtime` 行；dsh-login 会重新提供它负责的 `webRuntime` 服务（LAN 信任、`DSH_WEB_URL`），组合其余部分不受影响。

**自 0.2.3-alpha.1 起 fallback 不再拥有 `/`。** `dsh-remote-connection` 注册了一条精确 `/` 路由（`auth:'anonymous'`，resource `readRoot`）：匿名访客看到核心自己的连接页，已登录浏览器则被交给 `readResource('index.html')`——而 fallback 席位持有 handler（本插件正是如此）时它回 404。命名路由优先于 fallback，重复注册又会抛错，因此 `src/root-route.ts` 改为在 `webserver/request` 瀑布上接管 GET/HEAD `/`（不带 `token` 参数）：该钩子先于路由分发执行，请求被交给 dsh-login 的网关（`302 /login`，或带 peer 渲染的首页），而 `/?token=…` 仍落到原生 `authentication-token` 监听器。

## 运行测试

```bash
# 与 DSH 0.2.3-alpha.2 组合使用需 Node >=24.22.3（该版本上调了 engines 下限）。
# 按 lockfile 安装已发布的 DSH 依赖，无需另行检出 DSH 源码。
npm ci
npm test
npm run verify:imports
npm run build
```

`.spec.ts` 文件是标准的 vitest 测试定义，含纯逻辑/多用户相关套件（`users`、`ownership`、`hosts`、`session`、`gateway`、`admin-api`、`capabilities`、`remote-guard`、`remote-web-ui-compat`、`client-bundle`、`settings-panel`、`plugin-entry`、`bridge-list-filter` 等）。`connection`/`api-filter`/`multiuser-e2e` 三个 spec 已在 option A 适配时移除（它们测试的是已删除的 `dsh-host-apiproxy` `/api` 接管）；`dispatch-guard.spec.ts` 覆盖 dispatch-seam 守卫（准入打标、逐用户分发把关、`workspace.follow` 逐帧过滤），`remote-guard.spec.ts` 覆盖 REMOTE 层隔离守卫（含所有权收窄与管理员放行），桥墙（401 + 方法门 + 静默拒绝 + record/filter tee + 供给触发）由 `tests/api-bridge-auth.spec.ts` 覆盖。CI 在 Node 24.22.3 与最新 Node 24.x 上运行全量测试、旧单测冒烟、源码导入检查、构建及已提交产物一致性检查。`node --import tsx/esm tests/runner.mjs` 保留为轻量单测冒烟入口；`node tests/integration-runner.mjs` 直接执行标准网关、多用户登录/初始化/退出和完整插件 HTTP 集成用例。

## 项目结构

```
src/
├── index.ts          # Cordis 插件入口：注册鉴权路由、fallback 登录墙、webRuntime
├── config.ts         # schemastery 配置 schema（password、distIndex、dataDir、sessionTtl 等）
├── users.ts          # UserStore：用户记录、scrypt 哈希、凭据系统持久化
├── session.ts        # SessionStore：会话（用户 + 管理员标记）+ TTL 过期，跨重启持久化
├── ownership.ts      # OwnershipIndex: sessionId → 用户名索引（去抖写 JSON 文件）
├── hosts.ts          # TrustedHosts: 信任主机白名单（去抖 JSON 持久化）
├── api-filter.ts     # 纯谓词（AuthUser/USER_ALLOWED/isUserAllowed）
├── bridge-list-filter.ts  # wire 响应观察：owned 会话闭包 + session/workspace.list 收窄（供桥墙使用）
├── host-session-access.ts  # 惰性宿主侧会话面（sessionController 优先、typertGateway 兜底），供供给/列表探针
├── provision.ts      # DefaultWorkspaceProvisioner：按用户沙箱 + registry 工作区 + 种子会话
├── glue.ts           # 部署侧组合胶水（dshLoginOwnership 服务 + composeDshLoginGuard），见 docs/compose-guard.md
├── api-bridge-auth.ts  # 共享 /api 桥墙：401 + 方法门 + 静默拒绝 + 响应观察 tee
├── remote-guard.ts   # option A 隔离：typertGateway RBAC 守卫 + createRemoteIsolation 胶水
├── dispatch-guard.ts   # dispatch-seam 守卫：准入打标 + 逐用户分发把关 + workspace.follow 逐帧过滤（issue #11）
├── settings-panel.client.js  # 设置面板浏览器半边（纯 JS）：用户管理/账户分区，主题令牌样式
├── workspace-setting.ts  # 默认用户工作空间 runtime 开关（继承 BooleanSetting）
├── boolean-setting.ts  # live + 持久化的 {enabled} 运行时开关，被各管理开关复用
├── remote-web-ui-compat.ts  # 写入 remote-web-ui 的 enabled+requirePairingForLan+publicBaseUrl（settings 驱动、实时）
├── capabilities.ts  # 能力发现（deriveCapabilities）+ 读探针分类（isReadProbe）
├── admin-api.ts      # /api/auth/me + /api/auth/admin/* JSON 路由（设置面板后端）
├── plugin-api.ts     # 插件对外 HTTP API：/api/dsh-login/v1/session + /capabilities
├── auth.ts           # Cookie 管理 + 常量时间比较工具
├── gateway.ts        # 认证网关 fallback（登录墙 + serveStatic + peer-aware 首页渲染 + 旧版 connection.authorizeIndex）
├── login-api.ts      # POST /api/auth/login + logout + setup
├── login-page.ts     # 登录页与设置页 HTML
├── http-json.ts      # readBody/sendJson 工具 + resolveDshHome
├── root-route.ts     # 在 webserver/request 瀑布上接管 GET/HEAD /（自 0.2.3-alpha.1 起核心自带精确 / 路由）
└── web-runtime.ts    # webRuntime 接管：LAN 信任 + DSH_WEB_URL
dist/client.js        # 构建产物浏览器 bundle（npm run build:client）
scripts/build-client.mjs  # 生成 dist/client.js：设置面板 dsh.client 注册
tests/（24 文件 / 315 用例全绿）
└── *.spec.ts         # vitest 测试定义

## 许可证

MIT
