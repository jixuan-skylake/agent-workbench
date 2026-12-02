# Local Project Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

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

文件 `src/shared/contracts.ts`，所有 IPC 输入均为 unknown，校验后才成为对应请求；总 JSON 编码长度上限 64 KiB，成员上限32。所有 ID/requestId 使用 UUID。未知字段拒绝，防止偷偷携带 shell/path 字段。

- Provider = `codex | deepseek-harness | claude-code | antigravity`；Role = `coordinator | implementer | reviewer | tester`。
- Connection = `{id,name,provider,createdAt,status:'unverified',canStartSession:false,canSendMessage:false}`。
- Member = `{id,projectId,connectionId,name,role,joinedAt,sharing:'project-name-and-role'}`。
- Project = `{id,name,rootPath,coordinatorMemberId,createdAt}`。
- ProjectSnapshot = `{project:Project,members:Member[],directoryStatus:'available'|'unavailable'}`（存储层返回基础数据，main 补目录状态）。
- Event = `{seq,eventId,projectId:null|string,type,entityId,requestId,at}`；只记实体ID，不记表单全文或路径。
- Result<T> = `{ok:true,value:T} | {ok:false,error:{code,message,field?:string}}`；不带原始异常、SQL 或绝对内部堆栈。
- RegisterConnection = `{requestId,name,provider}`；CreateProject = `{requestId,name,directoryToken,members:{connectionId,name,role}[]}`；AddMember = `{requestId,projectId,connectionId,name,role:Exclude<Role,'coordinator'>}`。
- WorkbenchAPI 固定异步方法：`registerConnection(input):Promise<Result<Connection>>`、`listConnections():Promise<Result<Connection[]>>`、`chooseDirectory():Promise<Result<{token,displayPath}|null>>`、`createProject(input):Promise<Result<ProjectSnapshot>>`、`listProjects():Promise<Result<Project[]>>`、`getProject({projectId}):Promise<Result<ProjectSnapshot>>`、`addMember(input):Promise<Result<Member>>`、`listEvents({projectId,afterSeq}):Promise<Result<Event[]>>`。事件每页最多100，非法/负游标拒绝。无通用 invoke/readFile/execute API。
- 统一领域错误码至少包括 `VALIDATION_ERROR, CONFLICT, NOT_FOUND, PROJECT_EXISTS, DIRECTORY_UNAVAILABLE, DIRECTORY_EXPIRED, FORBIDDEN, SERVICE_UNAVAILABLE, STORAGE_ERROR`；UI 能将 field 定位表单。服务启动失败不得返回空列表假装新安装。
- Store 实例 `new WorkbenchStore(databasePath:string)`；读方法与 API 一致（基础 snapshot 不含 directoryStatus）；写方法 `registerConnection(input)`、`createProject(input,resolvedDirectory:{path,device,inode})`、`addMember(input)`。均返回 Result；`lookupReceipt(requestId,publicPayload):Result<unknown>|null` 在 directory token 验证前使用；publicPayload 是含 op 的规范化公开请求，摘要由存储层计算，不信任 renderer 传入摘要。
- 所有写请求在同一 DB 事务再次查 receipt 并校验同载荷；createProject 的摘要只来自原公开请求（含不透明 token），已解析路径是内部可信参数；已提交 receipt 不依赖 token 仍存在。重复加入同连接返回现有成员且不新增事件/改原成员，requestId仍按新公开载荷登记回执。

## Task 1: 契约、真实 SQLite 账本与基础工具链

**Files:** Create `package.json`, `package-lock.json`, `.node-version`, `tsconfig.json`, `eslint.config.mjs`, `.prettierignore`, `src/shared/contracts.ts`, `src/shared/validation.ts`, `src/coordinator/store.ts`, `tests/app/store.test.ts`, `vitest.config.ts`; Modify `.gitignore`, `.github/workflows/repository-quality.yml`, `THIRD-PARTY-NOTICES.md`。

**Interfaces:** 产出上述共享契约与 WorkbenchStore。脚本固定 `typecheck`, `lint`, `format:check`, `test:unit`, `build`；任务1的 build 为真实 tsc 输出（src/shared、src/coordinator），任务2扩为完整应用构建。Vitest Node 环境，不引入 renderer/应用 mock。

- [ ] 先写测试并保存 RED：注册未验证连接；原子建立含两名成员的项目；零/多协调者、跨项目/未知连接、重复成员、非法字段、超过长度/64KiB；测试失败须因缺实现而非工具坏。
- [ ] 实现 schema v1、WAL/foreign_keys、严格校验与幂等写；项目路径和 device/inode 唯一；主协调引用按项目归属约束，提交后唯一。新库只在不存在/空新文件初始化，既有 SQLite user_version0 含未知表也拒绝，不覆写。
- [ ] 写真库测试：事务内中间失败完全回滚；同 requestId 同载荷读回且无重复事件、不同载荷冲突；成员加入不改原归属；重开文件 ID不变；坏库/高版本库保全字节；事件分页/隔离。
- [ ] 注册/项目/成员受外键与唯一约束；错误转可展示 Result，未知存储异常失败关闭。DB目录文件权限按设计处理，关闭显式回收句柄。
- [ ] 将类型检查、静态/格式、真实单元测试与 build 加入现有 Ubuntu/macOS CI；Python 门槛保留，Node固定24.23.0，Action固定完整SHA；此时build验证领域包，不是应用GUI。
- [ ] `npm ci && npm run typecheck && npm run lint && npm run format:check && npm run test:unit && npm run build` 全通过后提交；详细记录 RED/GREEN、自检改动与文件。Node24 工具链由Root准备在 `.local/toolchain`，不全局安装。

## Task 2: Electron 进程、目录授权与安全桥

**Files:** Create `src/main/main.ts`, `src/main/bridge.ts`, `src/main/directories.ts`, `src/main/coordinator-client.ts`, `src/preload/preload.ts`, `src/coordinator/worker.ts`, `scripts/build-app.mjs`, `tests/app/directories.test.ts`, `tests/app/bridge.test.ts`, `tests/app/coordinator-client.test.ts`; Modify package scripts/config as needed；临时本地HTML only用于打包窗口加载，可由任务3替换。

**Interfaces:** 消费任务1 contracts/store；主进程只公开 WorkbenchAPI。utility process 私有消息为 `{id,method,args}` / `{id,result}`，超时10秒后所有 pending 请求返回 SERVICE_UNAVAILABLE，进程退出无盲重试。`DirectoryLeases` 接受可注入 clock，`choose(owner,canonical identity)`、`resolve(owner,token)`、`clearOwner(owner)`；process realpath/stat 由 main 提供，不依赖 renderer。

- [ ] 先失败测试：跨 owner、过期、目录换链接/删除、伪造参数/原始路径、同 public request receipt 在 token 过期后读回；记录RED。
- [ ] 用 argv 参数数组、`utilityProcess.fork` 启动项目自有协调进程，不用 shell。userData 默认应用独立目录；仅测试环境可用本进程启动参数选择专属 userData。单实例锁；主进程退出关闭worker；窗口关闭不删除账本；失败窗口显式错误。
- [ ] contextBridge 固定八方法；验证 sender webContents、main frame、精确URL；生产fileURL允许且仅主UI，开发不开放外网；阻止 navigation/windowOpen/permission，设置全部安全选项与 CSP。renderer可见内部路径仅选择展示和已选项目路径，不提供任意文件访问。
- [ ] main 的 createProject 先按规范化公开请求向worker查receipt，再验证本人token/目录identity，最后写；worker内再次检查receipt。同请求并发只有一事务写入，失败不消耗成功回执。
- [ ] `list/getProject`补目录可用状态，不读文件内容；坏目录保留项目。独立进程只打开本应用库，异常记录错误码/实体ID。
- [ ] build真正产出 main/preload/worker JS 与本地HTML，preload sandbox兼容CJS单文件；依赖/原生模块按 Electron45 ABI重建并验证能被 utility process 加载；Node 单元测试环境和 Electron native构建不能互相误用二进制（分离输出/依赖布局或前后显式重建并核验）。
- [ ] 聚焦测试与全套脚本通过，真实 launch 到空窗口且能从安全桥读空库；保存自检、构建与原生ABI证据后提交。此时GUI产品流程验收仍待任务3/4。

## Task 3: 项目、连接与成员的真实桌面界面

**Files:** Create `src/renderer/index.html`, `src/renderer/main.tsx`, `src/renderer/App.tsx`, `src/renderer/styles.css`, `src/renderer/components/ConnectionForm.tsx`, `src/renderer/components/ProjectForm.tsx`, `src/renderer/components/MemberSheet.tsx`, `vite.config.ts`, `tests/ui/foundation.spec.ts`; Modify `scripts/build-app.mjs`、package scripts。静态设计参考 `design/exports/v0.1/{01,02,03,05,05b}-*.png`，不可读.pen。

**Interfaces:** 只消费 window.workbench:WorkbenchAPI，所有本地领域状态来自该桥，无 localStorage模拟数据库或预置在线成员。F0目标页只有连接和项目/成员入口。

- [ ] 先写公开UI用例：空安装、登记未连接渠道、创建项目、唯一主协调验证、成员面板加入、重复加入不改原归属；未实现页应失败，记录RED。目录选择可在独立自动化测试替换原生对话框返回合成目录，但不能替换 bridge/store 结果；真实选择器另由Root核。
- [ ] 实现冷灰224px侧栏、近白主区域、石墨正文/靛蓝#4258C8；1440×960、min1000×700；304px成员监察栏窄窗折叠。真实错误/服务不可用不能被空状态盖住；异步按钮防重复提交，重试保留同 requestId至成功或明确重新修改载荷。
- [ ] 表单名称/职责/字段提示、可访问label与键盘顺序；sheet focus trap、Esc关闭未提交、关闭后回原按钮；点击成员详情不改变主输入目标。未连接输入与发送disabled且显示原因；不创建 queued 消息。
- [ ] 新成员回执为“已加入项目 · 尚未派工”；摘要意向仅项目名称与本次职责；不读项目内容。应用重启用真实持久库恢复。
- [ ] `npm run test:ui` 对自建Electron运行公开控件，不用私有store/evaluate赋值造状态；两个窗口尺寸+200%缩放能滚动且无水平溢出。截图存忽略QA目录，必要测试进程仅自有应用，结束精确清理。
- [ ] 自检通过、完整构建后提交。涉及的新增依赖同步归属说明。

## Task 4: 整包验证、CI收尾与开发说明

**Files:** Modify `.github/workflows/repository-quality.yml`, `README.md`, `CONTRIBUTING.md`, `AGENTS.md`（仅项目阶段状态，如仍说未批准设计则准确更新）, `THIRD-PARTY-NOTICES.md`; Create `docs/development/F0-VALIDATION.md`；必要新增 `tests/ui/recovery.spec.ts` 与 `scripts` 验证入口。

**Interfaces:** 消费1–3的实际代码和标准脚本；`npm run build`含renderer/main/preload/worker；`npm run test:ui`含启动与恢复。无供应商秘密，不联网推理。

- [ ] 核对完整F0验收表；为缺失行为补可检出错误的测试，不能以复制实现断言充数。独立测试角色与代码审查角色由Root另派，不由作者代签。
- [ ] CI两平台安装锁定依赖、类型/静态/格式/真库单测/完整构建；macOS运行Electron原生加载与公开UI冒烟，UbuntuUI若需要Xvfb用官方runner已有工具且不取消sandbox作兜底。固定Action SHA，产物仅合成测试证据。
- [ ] 执行坏库/未来版本/worker退出/重开恢复/目录消失及幂等错误矩阵；Root真实原生目录选择器、1440与1000窗口、键盘/缩放检查。按精确提交保存截图/测试与源码SHA，作者提交、独立通过、整合与UI通过分别记账。
- [ ] 更新README当前阶段为F0实际实现及限制，不称四平台已接入或已可派工；开发命令给出项目内Node/依赖和原生ABI处理，记录实验性Playwright限制。包体/签名/公证/自动更新/手机端不在本包。
- [ ] 全套通过后正常提交推送，中文PR说明完整F0而非中间尝试；等待用户针对新PR明确同意后才合入。

## 执行与自审记录

本计划落实用户“同意这个方案，合入 PR #3，然后继续推进开发”的现有授权，沿用职责单一的程序员与独立验收，不重复索取一般继续许可。实现前由可见Claude与Gemini分别核同一spec/plan；不可用或未回复不代签。普通只读准备与项目内依赖验证可先做。

自审：F0各节已映射任务1–4；共享 WorkbenchAPI/Store/Result 统一；复用固定字段和原始public请求摘要解决过期token与回执矛盾；事件每页100和成员32有真实边界用例；native ABI不把Node测试当Electron证据；所有旧资产不变。内部拆分与补丁版本由协调者裁决并写ledger，不扩大批准范围。
