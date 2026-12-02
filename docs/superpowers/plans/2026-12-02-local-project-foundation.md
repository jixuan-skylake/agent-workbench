# Local Project Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Revision:** V2，修正实施契约，不改变用户已批准 F0 范围。V1 原件保留在 Git 2fa9608；V1 审查回执保留。

**Goal:** 交付可运行的 F0 Mac 应用：登记未连接渠道、原子建立项目与唯一主协调者、新增成员、重启恢复。

**Architecture:** React renderer 经固定 preload 方法请求 Electron main；main 负责原生目录句柄与发送方验证，独立 utility process 为唯一 SQLite 写者。不开网络监听、不启动模型、不接管已有会话。

**Tech Stack:** Electron 45.5.0、React/react-dom 19.3.1、TypeScript 6.0.3（当前 typescript-eslint 不兼容最新 TS7，明确选择兼容版）、Vite 8.4.1、better-sqlite3 13.2.0、Vitest 5.1.2、Playwright 1.65.2、npm；开发 Node 24.23.0。版本来自官方 npm registry / Node 发行清单，只固定项目依赖，不改全局安装。其它 dev 工具用当前兼容补丁并锁入 package-lock。

**Spec:** [已获用户批准的 F0 设计](../specs/2026-12-02-mvp-foundation-design.md)，基于 PR #3 合并版本 c09a145790e8787dfc59e8c2335626127e456340。

## Global Constraints

- F0 不自动启动任何模型进程，也不发送项目内容给供应商。
- 窗口使用 `contextIsolation=true`、`nodeIntegration=false`、`sandbox=true`、`webSecurity=true`；只加载本地打包 UI。
- 不开放 TCP/HTTP 端口，不添加常驻 LaunchAgent；不让渲染器调用任意 IPC、shell、SQL 或路径读取。
- 名称 trim 后 1–80 个 Unicode 码点，拒绝 NUL、换行与控制字符；显示名 1–40 个码点。
- 一个连接在一个项目只对应一位成员；一个项目有且仅有一位主协调成员。加入不改变已有主协调者。
- 目录句柄绑定发起窗口，五分钟内可首次提交；已提交命令先按 requestId/载荷查回执，再判断句柄时效。
- SQLite 使用 foreign_keys、WAL 与事务，只有协调进程写库；高版本/损坏库失败关闭并保留原文件。
- 新应用默认没有示例项目/连接/消息。所有登记均未验证，不可发消息/启动会话。
- 保留源码与现有设计资产；.pen 只经 Pen 工具；不读私库/凭据/ENV、不改供应商配置。源码注释解释职责、关键流程、输入输出与失败边界。
- 每个任务单写者、作者自测与独立审查测试分开；新 PR 不自动合入。独立验证仅用专属 userData、合成目录和真实临时数据库。

## Review Focus

1. 提交已成功但 UI 响应丢失：同 requestId/载荷读回同结果，过期目录 token 不应阻止；不同载荷必须冲突（任务1/2）。
2. 目录选择后被删除/重命名/换 symlink 或从别的窗口重放 token：不得写入错误路径（任务2）。
3. 项目/成员跨项目引用、重复成员、零/多协调者：事务整体失败，不能留下半个项目或事件（任务1）。
4. SQLite native ABI、协调进程异常退出和未来 schema：不得把健康 Node 单测冒作 Electron 可用，不静默新建/覆盖（任务1/2/4）。
5. 窄窗/缩放、键盘、面板关闭后焦点和原生目录选择：必须由真实公开控件验证；mock 对话框只计自动化驱动（任务3/4）。

## 精确共享接口

文件 `src/shared/contracts.ts`，所有 IPC 输入均为 unknown，校验后才成为对应请求；总 JSON 编码长度上限 64 KiB，单项目累计成员上限32（创建和新增均限制）。所有 ID/requestId 使用 UUID。未知字段拒绝，防止偷偷携带 shell/path 字段。拒绝 C0/C1 控制字符、U+2028/U+2029；名称按 Unicode 码点计数。main 校验采用深度最多8的有界遍历：仅 plain object/array/primitive，拒绝循环/BigInt/Map/Set/TypedArray/非有限数/污染键，累计UTF-8预算64KiB；先限制字符串/数组长度，再计算字节，不直接对任意IPC对象JSON.stringify。该守卫不能保证在反序列化之前阻止所有内存消耗。

- Provider = `codex | deepseek-harness | claude-code | antigravity`；Role = `coordinator | implementer | reviewer | tester`。
- Connection = `{id,name,provider,createdAt,status:'unverified',canStartSession:false,canSendMessage:false}`。
- Member = `{id,projectId,connectionId,name,role,joinedAt,sharing:'project-name-and-role'}`。
- Project = `{id,name,rootPath,coordinatorMemberId,createdAt}`。
- ProjectSnapshot = `{project:Project,members:Member[],directoryStatus:'available'|'unavailable'}`（存储层返回基础数据，main 补目录状态）。
- Event = `{seq,eventId,projectId:null|string,type,entityId,requestId,at}`；只记实体ID，不记表单全文或路径。
- Result<T> = `{ok:true,value:T} | {ok:false,error:{code,message,field?:string}}`；不带原始异常、SQL 或绝对内部堆栈。
- RegisterConnection = `{requestId,name,provider}`；CreateProject = `{requestId,name,directoryToken,members:{connectionId,name,role}[]}`；AddMember = `{requestId,projectId,connectionId,name,role:Exclude<Role,'coordinator'>}`。
- WorkbenchAPI 固定异步方法：`registerConnection(input):Promise<Result<Connection>>`、`listConnections():Promise<Result<Connection[]>>`、`chooseDirectory():Promise<Result<{token,displayPath}|null>>`、`createProject(input):Promise<Result<ProjectSnapshot>>`、`listProjects():Promise<Result<Project[]>>`、`getProject({projectId}):Promise<Result<ProjectSnapshot>>`、`addMember(input):Promise<Result<{member:Member,disposition:'added'|'already_member'}>>`、`listEvents({projectId,afterSeq}):Promise<Result<Event[]>>`。事件每页最多100，afterSeq非负安全整数；按seq升序，projectId=null只读全局登记事件，UUID只读该项目，未知项目NOT_FOUND；其它列表按createdAt/joinedAt与ID稳定排序。listProjects只返回Project[]，目录状态只在getProject/createProject的Snapshot返回。无通用 invoke/readFile/execute API。
- 统一领域错误码至少包括 `VALIDATION_ERROR, CONFLICT, NOT_FOUND, PROJECT_EXISTS, DIRECTORY_UNAVAILABLE, DIRECTORY_EXPIRED, FORBIDDEN, SERVICE_UNAVAILABLE, STORAGE_ERROR`；UI 能将 field 定位表单。服务启动失败不得返回空列表假装新安装。
- Store 实例 `new WorkbenchStore(databasePath:string,options?:{nativeBinding?:string})`；读方法与 API 一致（基础 snapshot 不含 directoryStatus）；写方法 `registerConnection(input)`、`createProject(input,resolvedDirectory:{path:string,device:string,inode:string})`、`addMember(input)`。均返回 Result；`lookupReceipt(requestId,publicPayload):Result<unknown>|null` 在 directory token 验证前使用；publicPayload 是含 op 的规范化公开请求，摘要由存储层计算，不信任 renderer 传入摘要。
- 仅成功变更/成功幂等读回写receipt，失败不登记。所有写请求在同一 DB 事务再次查 receipt 并校验同载荷；createProject 的摘要只来自原公开请求（含不透明 token），已解析路径是内部可信参数；已提交 receipt 不依赖 token 仍存在。重复加入同连接返回原member与disposition=already_member且不新增事件/改原成员，忽略的新name/role不得冒称已采用；requestId仍按新公开载荷登记回执。规范载荷使用校验/trim后的值、递归键排序、数组原序（成员换序视为冲突）、op字段与sha256:v1前缀；不由renderer传摘要。

## Task 1: 契约、真实 SQLite 账本与基础工具链

**Files:** Create `package.json`, `package-lock.json`, `.node-version`, `tsconfig.json`, `eslint.config.mjs`, `.prettierignore`, `src/shared/contracts.ts`, `src/shared/validation.ts`, `src/coordinator/store.ts`, `tests/app/store.test.ts`, `vitest.config.ts`; Modify `.gitignore`, `.github/workflows/repository-quality.yml`, `THIRD-PARTY-NOTICES.md`。

**Interfaces:** 产出上述共享契约与 WorkbenchStore。脚本固定 `typecheck`, `lint`, `format:check`, `test:unit`, `build`；任务1的 build 为真实 tsc 输出（src/shared、src/coordinator），任务2扩为完整应用构建。Vitest Node 环境，不引入 renderer/应用 mock。

- [ ] 先写测试并保存 RED：注册未验证连接；原子建立含两名成员的项目；零/多协调者、跨项目/未知连接、重复成员、非法字段、超过长度/64KiB；测试失败须因缺实现而非工具坏。
- [ ] 实现 schema v1、WAL/foreign_keys、严格校验与幂等写；规范路径唯一；不持久化UNIQUE(device,inode)，因为删除目录的inode可能重用。main创建前只对当前仍存在的旧项目做实时bigint dev/ino别名比较，未存在项目不占陈旧inode。SQLite用BEGIN IMMEDIATE；project_members上(project_id,id,role)唯一及WHERE role=coordinator部分唯一索引；projects用非空coordinator_member_id与固定coordinator_role，延迟复合外键(id,coordinator_member_id,coordinator_role)引用同项目同角色成员，提交后恰一协调者。新库只在不存在/空新文件初始化；非空库先文件头+readonly打开核user_version、quick_check及完整schema，固定application_id=0x41574231（AWB1），schema对象集合与约束完整核验；合法v1才读写打开并设WAL/foreign_keys/busy_timeout=3000。新库允许不存在/0字节，以及合法空SQLite且无schema对象、user_version=0、application_id=0（初始化中断恢复）；其余未知v0、外来app_id、高版本、坏库拒绝，不覆写、不先写WAL/SHM。建表/user_version/application_id在同事务，WAL在事务外。
- [ ] 写真库测试：事务内中间失败完全回滚；同 requestId 同载荷读回且无重复事件、不同载荷冲突；成员加入不改原归属；重开文件 ID不变；坏库/高版本/外来application_id库保全主文件字节且不新增WAL/SHM；直接SQL绕过store验证协调者跨项目/错角色/双协调约束；事件分页/隔离。
- [ ] 注册/项目/成员受外键与唯一约束；错误转可展示 Result，未知存储异常失败关闭。DB目录文件权限按设计处理，关闭显式回收句柄。
- [ ] 将类型检查、静态/格式、真实单元测试与 build 加入现有 Ubuntu/macOS CI；Python 门槛保留，Node固定24.23.0，Action固定完整SHA；此时build验证领域包，不是应用GUI。
- [ ] `npm ci && npm run typecheck && npm run lint && npm run format:check && npm run test:unit && npm run build` 全通过后提交；详细记录 RED/GREEN、自检改动与文件。Node24 工具链由Root准备在 `.local/toolchain`，不全局安装。

## Task 2: Electron 进程、目录授权与安全桥

**Files:** Create `src/main/main.ts`, `src/main/bridge.ts`, `src/main/directories.ts`, `src/main/coordinator-client.ts`, `src/preload/preload.ts`, `src/coordinator/worker.ts`, `scripts/build-app.mjs`, `tests/app/directories.test.ts`, `tests/app/bridge.test.ts`, `tests/app/coordinator-client.test.ts`; Modify package scripts/config as needed；临时本地HTML only用于打包窗口加载，可由任务3替换。

**Interfaces:** 消费任务1 contracts/store；主进程只公开 WorkbenchAPI。utility process 私有消息为 `{id,method,args}` / `{id,result}`，启动握手就绪后才处理命令；坏/高版本库握手报STORAGE_ERROR及非秘密原因分类。超时10秒后全部pending返回SERVICE_UNAVAILABLE并标记结果未知，终止该worker，不接受迟到回复、不自动重启/重放；恢复仅完整重启应用，busy_timeout=3000限制旧worker退出竞争；杀进程不能证明事务没提交，重开后只查同requestId回执。应用退出先请求db.close，有界等待后只清理自有worker。`DirectoryLeases` 接受可注入 clock，`choose(owner,{selectedPath,canonicalPath,device,inode})`、`resolve(owner,token)`、`consume(owner,token)`、`clearOwner(owner)`；realpath.native与stat({bigint:true})由main提供，dev/ino以十进制string跨进程。保存原selectedPath，提交重新realpath该路径并比canonicalPath与dev/ino，不能只检查旧canonicalPath。失败提交不消费token；成功、五分钟到期、同窗口重新选择、窗口关闭/重载时失效。同requestId有in-flight表：同摘要挂同promise，不同摘要立即CONFLICT；完成后移除。每窗口仅一有效token，重新选择替换旧token；窗口重载/销毁清理。来源守卫先于receipt，已成功回执允许同一本机用户另一合法窗口读回（其它窗口本已能列出项目）；未提交token仍核owner。chooseDirectory只允许一个原生对话框在途，重入返回CONFLICT。

- [ ] 先失败测试：跨 owner、过期、目录换链接/删除、伪造参数/原始路径、同 public request receipt 在 token 过期后读回；记录RED。
- [ ] 用 argv 参数数组、`utilityProcess.fork` 启动项目自有协调进程，不用 shell。userData 默认应用独立目录；仅测试环境可用本进程启动参数选择专属 userData。单实例锁；main realpath/stat用异步API；打包核main/preload不含better-sqlite3。主进程退出关闭worker；窗口关闭不删除账本；失败窗口显式错误。
- [ ] contextBridge 固定八方法；验证 sender webContents、main frame、精确URL；senderFrame非null且等于mainFrame；URL规范化精确匹配生产主UI fileURL，不用startsWith；开发仅!app.isPackaged且显式标记的127.0.0.1准确端口。不开放外网；webviewTag=false，拦will-attach-webview/will-redirect/will-navigate/windowOpen，permissionRequest/Check均拒绝，设置全部安全选项与CSP。F0保留本地fileURL以减少协议路由代码，使用准确文件URL/mainFrame/CSP/拒绝导航补偿；仅加载本应用打包内容，后续增加远程内容前必须重新审边界。renderer可见内部路径仅选择展示和已选项目路径，不提供任意文件访问。
- [ ] main 的 createProject 先按规范化公开请求向worker查receipt，再验证本人token/目录identity，最后写；worker内再次检查receipt。同请求并发只有一事务写入，失败不消耗成功回执。
- [ ] `getProject`以及`createProject`首次/receipt命中两条路径均实时补directoryStatus；`listProjects`只返回Project[]不补状态。目录可用检测不读正文；坏目录保留项目。错误：非法/未知字段/超量VALIDATION_ERROR；伪造或跨窗口token FORBIDDEN；已过期/已消费无receipt DIRECTORY_EXPIRED；删除/换链接 DIRECTORY_UNAVAILABLE；不同requestId载荷CONFLICT；坏/高版本库 STORAGE_ERROR并不同reason（schema-newer/corrupt/unknown-schema）。独立进程只打开本应用库，异常记录错误码/实体ID。
- [ ] build真正产出 main/preload/worker JS 与本地HTML，preload sandbox兼容CJS单文件；依赖/原生模块按 Electron45 ABI重建并验证能被 utility process 加载；Node 单元测试环境和 Electron native构建不能互相误用二进制：node_modules保持Node24 binding供Vitest；构建时将better-sqlite3按锁定包内容放入独立忽略目录`.local/electron-native`并在该隔离树运行electron-rebuild，只复制得到的Electron binding至`dist/native/electron/better_sqlite3.node`，worker以nativeBinding参数显式选择。严禁原地重建主node_modules；先Electron utilityProcess真实读写，再重跑Node单测证明两ABI互不破坏，记录arch/electron/modules版本。
- [ ] 聚焦测试与全套脚本通过，真实 launch 到空窗口且能从安全桥读空库；保存自检、构建与原生ABI证据后提交。此时GUI产品流程验收仍待任务3/4。

## Task 3: 项目、连接与成员的真实桌面界面

**Files:** Create `src/renderer/index.html`, `src/renderer/main.tsx`, `src/renderer/App.tsx`, `src/renderer/styles.css`, `src/renderer/components/ConnectionForm.tsx`, `src/renderer/components/ProjectForm.tsx`, `src/renderer/components/MemberSheet.tsx`, `vite.config.ts`, `tests/ui/foundation.spec.ts`; Modify `scripts/build-app.mjs`、package scripts。静态设计参考 `design/exports/v0.1/{01,02,03,05,05b}-*.png`，不可读.pen。

**Interfaces:** 只消费 window.workbench:WorkbenchAPI，所有本地领域状态来自该桥，无 localStorage模拟数据库或预置在线成员。F0目标页只有连接和项目/成员入口。

- [ ] 先写公开UI用例：空安装、登记未连接渠道、创建项目、唯一主协调验证、成员面板加入、重复加入不改原归属；未实现页应失败，记录RED。目录选择可在独立自动化测试替换原生对话框返回合成目录，但不能替换 bridge/store 结果；真实选择器另由Root核。
- [ ] 实现冷灰224px侧栏、近白主区域、石墨正文/靛蓝#4258C8；1440×960、min1000×700；304px成员监察栏窄窗折叠。真实错误/服务不可用不能被空状态盖住；异步按钮防重复提交，原载荷重试保留同requestId，修改任一字段或重新选目录生成新requestId；错误不清空字段或目录选择，失败不消耗token。
- [ ] 表单名称/职责/字段提示、可访问label与键盘顺序；sheet focus trap、Esc关闭未提交、关闭后回原按钮；点击成员详情不改变主输入目标。未连接输入与发送disabled且显示原因；不创建 queued 消息。
- [ ] 新成员首次新增回执为“已加入项目 · 尚未派工”；already_member明确提示“已是项目成员，本次未修改姓名或职责”；摘要意向仅项目名称与本次职责；不读项目内容。应用重启用真实持久库恢复。
- [ ] `npm run test:ui` 对自建Electron运行公开控件，不用私有store/evaluate赋值造状态；两个窗口尺寸+200%缩放能滚动且无水平溢出。截图存忽略QA目录，必要测试进程仅自有应用，结束精确清理。
- [ ] 自检通过、完整构建后提交。涉及的新增依赖同步归属说明。

## Task 4: 整包验证、CI收尾与开发说明

**Files:** Modify `.github/workflows/repository-quality.yml`, `README.md`, `CONTRIBUTING.md`, `AGENTS.md`（仅项目阶段状态，如仍说未批准设计则准确更新）, `THIRD-PARTY-NOTICES.md`; Create `docs/development/F0-VALIDATION.md`；必要新增 `tests/ui/recovery.spec.ts` 与 `scripts` 验证入口。

**Interfaces:** 消费1–3的实际代码和标准脚本；`npm run build`含renderer/main/preload/worker；`npm run test:ui`含启动与恢复。无供应商秘密，不联网推理。

- [ ] 核对完整F0验收表；为缺失行为补可检出错误的测试，不能以复制实现断言充数。独立测试角色与代码审查角色由Root另派，不由作者代签。
- [ ] CI两平台安装锁定依赖、类型/静态/格式/真库单测/完整构建；macOS运行Electron原生加载与公开UI冒烟，Ubuntu不作为Electron UI必过平台；其Node真库/完整构建仍必过。Electron native/UI以macOS必过，保持sandbox=true，不用--no-sandbox绕过内核限制。固定Action SHA，产物仅合成测试证据。
- [ ] 执行坏库/未来版本/worker退出/重开恢复/目录消失及幂等错误矩阵；Root真实原生目录选择器、1440与1000窗口、键盘/缩放检查。按精确提交保存截图/测试与源码SHA，作者提交、独立通过、整合与UI通过分别记账。
- [ ] 更新README当前阶段为F0实际实现及限制，不称四平台已接入或已可派工；开发命令给出项目内Node/依赖和原生ABI处理，记录实验性Playwright限制。包体/签名/公证/自动更新/手机端不在本包。
- [ ] 全套通过后正常提交推送，中文PR说明完整F0而非中间尝试；等待用户针对新PR明确同意后才合入。

## 执行与自审记录

本计划落实用户“同意这个方案，合入 PR #3，然后继续推进开发”的现有授权，沿用职责单一的程序员与独立验收，不重复索取一般继续许可。实现前由可见Claude与Gemini分别核同一spec/plan；不可用或未回复不代签。普通只读准备与项目内依赖验证可先做。

自审：F0各节已映射任务1–4；共享 WorkbenchAPI/Store/Result 统一；复用固定字段和规范化public请求摘要、在途请求去重解决过期token与回执竞态；事件每页100和成员32有真实边界用例；native ABI不把Node测试当Electron证据；所有旧资产不变。内部拆分与补丁版本由协调者裁决并写ledger，不扩大批准范围。
