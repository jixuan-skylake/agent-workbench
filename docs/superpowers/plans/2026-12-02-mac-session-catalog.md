# Mac 项目会话目录与 Claude 根列表 V2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Mac 已登记项目的会话页，用独立授权的只读入口展示 Claude SDK 归类到该目录的真实根会话，并核对原客户端已知 ID。

**Architecture:** UI 仅调用定型本机 bridge，主进程绑定窗口/目录身份、纯 TypeScript 核心负责视图/授权/分页。按需启动独立 utility 调用未修改的官方 SDK，只让经过目录核对的根元数据离开 helper。数据库进程继续提供既有项目事实。

**Tech Stack:** Node 24.23.0、Electron 45.5.0、TypeScript 6.0.3、React 19.3.1、Vitest、Playwright、Anthropic 官方 TypeScript SDK 0.3.334。

**Spec:** 随附 [Mac 项目会话目录与 Claude 根列表](../specs/2026-12-02-mac-session-catalog.md)，整合入库时两份文档成对移动并更新相对链接。长期验收另见 docs/superpowers/specs/2026-12-02-directory-session-aggregation.md。

## Global Constraints

- 基线 92adc9219d90628b9e49b779df04136a5fc2f9c8；先对照届时 main 并验证没有其他作者占用同范围。
- F0 的 Provider、schema 1、主收件人、SQLite worker、写回执与项目注册 DirectoryLeases 保持原语义。
- SDK 方法仅 listSessions；源页长严格 25（测试注入 1），最多 80 页/2,000 原始行、单次 10 秒、投影 IPC 64 KiB；每页正常结束等待 exit 1 秒，必要时 kill 本次自有 helper 并再等 1 秒。两次有界等待结束仍未观测 exit 时保持 admission 关闭。真实 SDK 的空页只表示本次未见。
- 源码运行精确锁 0.3.334，helper 外不装载 SDK。合成与真实样本分开。CI 不读取任何日常供应商历史。
- sourceInstance={configRoot,device,inode}。默认 profile 根由 os.homedir() 与固定子目录 .claude 解析。父环境只判断 CLAUDE_CONFIG_DIR/CLAUDE_CODE_PROJECT_DIR_NAME 两个固定键存在性；任一存在即禁用。生产 helper 构造的 env 仅 LANG=C、CLAUDE_CONFIG_DIR=已核 configRoot。
- Mac 优先；后续 Windows 桌面和 Linux/VS Code 集成终端交互 TUI 不在本轮实现。跨项目协调时间/申请焦点先取得用户当次同意。

## Review Focus

- 异步原生授权框打开期间撤回或切换同一项目，再确认旧框不能获得 grant（任务 1、2）。
- 所有源行因缺 cwd 或越界被过滤时，分页仍按原始行数向前；同 ID、不同项目/来源和迟到旧页不能串视图（任务 1、3）。
- 获取 SDK 结果期间目录被同路径替换、owner reload 或收紧采集锁；已排队的结果不可再出现在界面（任务 2、4）。
- SDK 暂时不可读只给空数组、迁移 cwd 回填、含自定义桶或彼此相同名称的会话时，应保留部分/未知及实际来源证据（任务 3、4）。
- helper 挂起或已收到取消但尚未证实退出时，F0 仍可用，应用不得另起第二个读者或杀日常 Claude（任务 3、4）。

---

### 任务 1 · 纯目录契约、视图生命周期及分页

**Files:** 创建 src/shared/catalog.ts（公开 DTO/验证）、src/catalog/catalog.ts（无 UI 依赖的服务）、tests/app/catalog.test.ts。

**Interfaces:** 消费 spec 中 R、Source、SourceState、CatalogPage；导出 class Catalog，构造器依赖 CatalogPorts。公开 open(owner,n,projectId)、close(owner,n)、grant(owner,target)、revoke(owner,target)、read(owner,input) 对应 spec 中的异步结果；dropOwner(owner):void、invalidateSource(owner,source,reason):void 用于生命周期封口。owner 是调用方持有的 symbol。CatalogPorts 仅承载 describeProject(projectId)、prepareSource(project,source,signal)、confirmRead(scope)、verifyScope(scope)、listPage(scope,offset,limit,signal)、invalidate(owner,notice)；输入/输出定型，禁止动态 action。describeProject 返回可信 ProjectScope（projectId、DirectoryIdentity）；prepareSource 只在 grant 阶段调用，返回 Promise<Result<SourcePreparation>>。SourcePreparation 为 {available:false,reason} 或 {available:true,sourceInstance:{configRoot,device,inode}}；后一形状本版仅用于 claude-code。固定未接入来源返回前者，不检查其本机配置。该端口只核本项目授权范围、父环境指定键存在性、默认配置根元数据和长路径门，不调用 SDK、不读配置库或历史。每个 await 后 Catalog 检查 owner/视图/授权代次和 signal；失效的准备结果不能再打开确认框或发出 grant。BoundScope 同时绑定项目目录、来源实例及允许范围，confirmRead 返回本人选择；verifyScope 在每次异步间隙后重新验证。listPage 返回 {rawCount:number,rows:ScopedRoot[],excluded:number}，ScopedRoot 为经可信验证的原生 UUID、有限时间及归档三态。所有方法在实现处注明 owner、代次、失败和上限语义。

- [ ] 写失败用例 revisionOrdering、coverageForFilteredOrDuplicate、oldConfirmationCannotGrant、oldPageCannotRevive、filteredPageAdvances、singleUseCursor、boundedPages。关键断言包括 await grant 后撤权旧确认的结果无权限、0 个接受行/原页 1 行仍给 continuation、下一源 offset 为 1、另一 owner 的 cursor 调用没有产生 listPage、80 页耗尽后 continuation 为 null。另测异步 A→B→A、水位重放、两个同 8 位短前缀的合法 UUID 分别在第 1、2 页出现，旧 label 保留、每个 label 加独立本轮序号；第 3 页重复根不再出行。核各页 coverage 六项及当前代次 key，刷新清选择/映射。相等 revision 不重复追加，过期 n 返回 CONFLICT/stale-navigation、重入刷新合并及撤权使排队 next 失效。
- [ ] 运行 npm run test:unit -- tests/app/catalog.test.ts，确认缺少 Catalog/错误语义导致行为测试红灯。
- [ ] 实现上述接口、固定枚举校验和清理逻辑。每个文档仅一视图，每次 grant/new refresh 增代；连续页更新在同一快照下签发一次消费令牌，把源 offset 和完整 UUID 保留后台。CatalogPage.coverage 固定为 pageRawCount、pageExcludedCount、pageDuplicateCount、totalScannedPages、totalScannedRawRows、totalVisible，仅传整数。按设计表返回 Result 失败或成功状态，禁止在供应商错误上丢失状态原因。记录安全计数，不缓存 vendor 原对象或路径标题。
- [ ] 再跑同一单测和 npm run typecheck；确认所有 barrier 测试能重现规定的事件顺序，无定时猜测。
- [ ] 独立提交「实现会话目录授权代次与分页契约」，单元审查通过后交给任务 2 的单写者。

### 任务 2 · Mac 可信授权和项目会话页

**Files:** 创建 src/main/catalog-ports.ts、src/renderer/components/SessionCatalog.tsx、tests/app/catalog-bridge.test.ts、tests/ui/catalog.ts；修改 src/shared/contracts.ts、src/preload/preload.ts、src/main/bridge.ts、src/main/main.ts、src/main/coordinator-client.ts（仅添加故障清理通知，如已有订阅则复用）、src/renderer/App.tsx、src/renderer/styles.css、tests/app/electron-smoke.mjs、tests/ui/foundation.spec.ts。复用现有 src/main/directories.ts，无须拓宽其登记租约。

**Interfaces:** 消费任务 1 的 Catalog、CatalogPorts、SourceState 与 CatalogPage；按 spec 逐项公开 openCatalog、closeCatalog、grantCatalogSource、revokeCatalogSource、readCatalog、onCatalogInvalidated。失效通知形状 {viewId,source,state:SourceState}，撤权回执 R<{state:SourceState}>；二者按 view/source 内单调 revision 与本地撤权意图水位仲裁。失效事件仅 live/URL/owner 仍匹配的 webContents 可收；listener 取得净化通知与本监听器解除订阅函数。MacCatalogPorts 起初读源均标 unavailable；测试用构造注入的 fake adapter 不出生产包。

- [ ] 写失败用例 cancelNativeGrantAfterRevoke、reloadDuringVerify、captureLockClearsRows、outOfOrderRevokeNotification、untrustedAfterNavigation 和 publicCatalogPreservesCoordinator。验证错 frame/URL、注册租约传给 grant、伪造页令牌、取消原生窗口、同路径替换和 owner 销毁皆无源读取/无旧行；撤权点击时同步升本地意图序号、先清屏；其后的晚到旧页和较低 revision 皆不能抢回内容。外部可信测试锁清屏可见 capture-locked，解除不会自动重授。公开产品只有手动撤权，不能声称已实测跨 App 秘密自动检测。真实 Electron smoke 的公开方法清单从原八种按六个明确名称扩展，并断言 onCatalogInvalidated 没暴露 event/ipcRenderer。
- [ ] 运行 npm run test:unit -- tests/app/catalog-bridge.test.ts 和构建后的 npm run test:electron，确认新增公开方法/通知契约尚缺。
- [ ] 实现可信 ports 对 getProject/inspectDirectory/verifyDirectory 的复用、窗口原生确认、服务状态与销毁封口、独立视图路由。显示四来源、真实覆盖、刷新/加载更多/撤回和主输入；selection 不写 member 或 coordinator。测试组件只通过明确注入调用，公开 renderer 无项目路径或通用命令入口。preload 拒绝非函数监听器，解绑只影响本次 wrapper；主进程 before-quit、destroyed 的 helper 清理由任务 3 接入。
- [ ] 运行 npm run test:unit -- tests/app/catalog-bridge.test.ts、npm run build、npm run test:electron、npm run test:ui、npm run test:recovery。以正常项目入口检查现有 F0 库可打开，成员/主收件人/回执稳定，目录在重开后不保有 grant，四行状态诚实。tests/ui/catalog.ts 增加 1440×960、1000×700、两种布局的 200% 显示和 Tab/Shift-Tab/Enter 焦点验证，断言无水平溢出且主输入收件人始终属于当前项目。
- [ ] 独立提交「在 Mac 项目中加入可撤销的会话目录」，节点只标目录基础。立刻接续任务 3，以实际根列表为该主线目标。

### 任务 3 · 官方 Claude SDK 根列表与隔离 helper

**Files:** 创建 src/catalog/claude-roots.ts（SDK 类型相容的纯投影与调用）、src/catalog/claude-worker.ts（独立 utility 的单次端点）、src/main/claude-catalog-client.ts（生命周期和受限 IPC）、tests/app/claude-roots.test.ts、tests/app/claude-catalog-client.test.ts；修改 src/main/catalog-ports.ts、src/main/main.ts（destroyed、before-quit 与两类自有 utility 的退出屏障）、scripts/build-app.mjs、package.json、package-lock.json、THIRD-PARTY-NOTICES.md 与 tests/app/electron-smoke.mjs 的构建文件清单。

**Interfaces:** readClaudeRoots(list: ClaudeList, root: string, offset: number, limit: number): Promise<{rawCount:number,rows:ScopedRoot[],excluded:number}>；ClaudeList 只接受 spec 中的固定根和五个显式选项，返回兼容 SDK 的只读对象数组。主进程 getClaudeRootPage(scope,offset,limit,signal) 与 CatalogPorts.listPage 同型。单次 helper 接受 {id,root,offset,limit}，返回 {id,ok:true,rawCount,rows,excluded} 或 {id,ok:false,reason}，一项工作后结束；主进程独立验证分页、行数、字节、字段、身份、退出与授权。基线 esbuild 0.28.2 的 node24 + cjs + external 保留原生动态 import 已有实测，仍须用当次发布产物验证。

- [ ] 已有合成运行前置：核 claude-preflight/runtime-probe/CLAUDE-SYNTHETIC-RUNTIME-PREFLIGHT.md（SHA 564b419b…91d6），实际 import-only 与外部内存 store 7 组，17 次取样均未见子进程/INET FD。未实测宿主历史、OS 网络阻断或 Electron utility。不要为修正报告目录名重做合成测试。
- [ ] 写失败用例 defaultProfileGate、scopeIsBoundBeforeAndAfter、bucket200Allowed201Blocked、onlyCallsOfficialRootList、dropsForeignMetadata、emptyIsPartial、unconfirmedExitBlocksNewRead。用两个共享短前缀的合法 UUID、A/A2/A-child/另一 worktree、缺 cwd、异常时间、缺 archived 和含敏感文本的 getter/sentinel 构造输入。断言调用恰为 list({dir:A,includeWorktrees:false,includeProgrammatic:true,limit:1,offset:0})，只取四个源字段；undefined -> unknown，非法时间不展示，空数组不给“全部为空”。分别断言 sanitized NFC UTF-16 长 200/201，包含 surrogate pair、NFD 组合、symlink 实际返回 cwd 拼写不同均有对照；长度拒绝、默认配置根重建、父进程两个指定键存在（含空值）、不同意共享桶分类均零次 fork。helper 配置只传两固定键，不枚举/读取父环境值。成功响应未真正退也挡下一页，exit 延迟、响应后非零退出、超时、锁、跨 revoke/regrant/dropOwner 及 before-quit 的两类 utility 退出都要有屏障测试；原始 rawCount > limit、排除数与返回行数不一致/负计数/64 KiB 超包清空为 interrupted/invalid-response。源 helper 故障期间 F0 getProject 正常。
- [ ] 运行 npm run test:unit -- tests/app/claude-roots.test.ts tests/app/claude-catalog-client.test.ts，确认因缺适配器或错误投影红灯。
- [ ] 在已完成的合成运行前置基础上，添加未修改的官方 SDK 精确锁依赖，保留上游许可；scripts/build-app.mjs 将 claude-worker 建为独立 external-SDK 的入口，生产仅在该 helper 按需原生动态 import 官方 ESM。将 helper 输出到 dist/catalog/claude-worker.cjs，保留 external 包的原生动态 import()；用实际 Electron utility smoke 验证官方 ESM 可从此入口加载；主/SQLite/preload/renderer 依赖图均不包含 SDK。使用 process.parentPort 的固定 DTO 和可信 cwd。默认 configRoot 从 os.homedir()/.claude 原路径 stat/realpath 得到，grant 确认前后、页调用前后均比 canonical/dev/ino。预检查父 env 中两个固定键是否存在后，新建 env={LANG:"C",CLAUDE_CONFIG_DIR:configRoot}；不设 HOME/CODEX_HOME、PATH 或其他父变量，不枚举 ENV。测试验证传参恰两键；真实 utility smoke 单列启动后系统注入的键是否存在/数量和受控哨兵未透传，不输出值。调用范围明示允许前不接宿主历史，不发模型调用。
- [ ] 实现作用域限定、双侧投影断言、时间/字节与 helper 退出管理。根长门按固定发行版 canonicalRoot.normalize("NFC").length <= 200 做调用前守卫，精确边界按 UTF-16 计。scope 不足、父 env 门失败、超限或测试采集锁均零调用。共享桶/迁移风险无法从物理目录排除，在原生说明中明示并获得其 SDK 归类范围授权；不扩展为读其他工程的授权。SDK cwd 仍逐 JS 字符精确比较，不作 NFC 修复；lastModified 用 finite epoch ms 和 Date 有效范围检查，缺 archived 保守 unknown。每页读端即使已回包也必须观测正常 exit=0 后重核身份才发布。超时/正常退出宽限/自有 kill 及双 utility 的 quit 失败策略按 spec；关窗仅终结自有该读端、保留 macOS 应用。禁止 listSubagents、getSessionMessages、query、resume、repair；子能力标待核。独立创建隔离的空 profile，不读宿主私库，单验真实本地 SDK 分支及实际 Electron utility 加载/退出。记录受控文件变化、观察时段及进程/网络取样次数、实际官方方法，无 CLI 或网络事件仅按真实观察强度陈述。此阶段与既有 InMemory 路径打分分开。
- [ ] 运行上述单测、npm run typecheck、npm run lint、npm run format:check、npm run build、npm run test:electron。静态检查 external 的 .cjs 构建仍保留 import()，实测 utility 加载；在项目的 macOS/Ubuntu CI 各记录 npm ci --ignore-scripts 的安装耗时、实际平台 optional 包/体积、总耗时与 15 分钟 job 预算。官方 darwin-arm64 包压缩约 181 MB、原生程序约 401 MB；Linux 用实际包计量。锁保留完整依赖，不全局 omit=optional（会影响 esbuild 等），不预判 CI 足够或跳过质量门。THIRD-PARTY-NOTICES 说明厂商保留权利/适用上游条款、Apache-2.0 仅项目自身；本轮无预编译重分发。复核依赖完整性；独立提交「接入 Claude 官方根列表并隔离读取进程」。没有原端数据命中时，报告能力只到隔离或合成链路。

### 任务 4 · Mac 原端对照、兼容和交付

**Files:** 修改 src/main/main.ts（仅三开关同时成立时注入测试函数）与 tests/app/electron-smoke.mjs（覆盖非测试安装及 14 方法边界），创建 tests/ui/catalog-roots.spec.ts（普通 CI 仅闭合的合成输入，显式本机授权模式另行启动），按需复用 tests/ui/catalog.ts；修改 README.md、docs/development/F0-VALIDATION.md（只追加后续节点链接）和 package.json 的明确手动入口 test:catalog:mac（node tests/ui/catalog-roots.spec.ts）。每次实际样本的精确 cwd、原生会话 ID、运行证据保存在私有协调目录，公开库只留可再现步骤/计数/限制。

**Interfaces:** 通过任务 2 的公开会话页操作。原端样本由协调者提供本机已知匹配的 UUID 和授权目录，敏感资料不作测试参数、日志或聊天。仅当 !app.isPackaged && NODE_ENV==="test" && 已有 --workbench-test-user-data 为专属绝对路径，在 main 的 app 对象上装 matchCatalogRoot(viewId,source,expectedUuid):{matched:boolean,count:number}，由 electronApp.evaluate 传单个预先独立获得的 UUID。调用时现核活跃 view/source/grant；未授权、已撤权或未知视图均返回 {matched:false,count:0}。不经 preload，不返回行、非目标 ID、原始对象或私库路径。少任一开关则函数本身不存在；非测试/普通 launch 与 14 个公开方法清单分别验。另以窗口显示 label/时间做交叉检查。

- [ ] 先建失败的 noOracleOutsideIsolatedMain、onlyOneExpectedUuid、knownRootVisibleAfterGrant 和 latePageCannotRestoreRevokedView。以 运行时的实际属性存在性和 typeof 检查 main：普通启动不存在可调用函数，renderer/preload 一律不可达，撤权后匹配为 false/0。默认自动测试使用本项目合成 fixture，明确真实端模式无指定目标/无本次授权时跳过并输出「真实验收未执行」，不伪造通过。验收记录分已知根/原端新根/归档/直接父边/运行态，缺证分别待核。
- [ ] 红灯应能在受控缺失根或不安全假适配器上复现；绿灯先在同版真实构建的合成 fixture 路径得到。保持原产品实现单写者；若独立审核发现缺陷，给原作者连续编号整改后复验。
- [ ] 在获准的精确项目、原生说明确认和采集解锁后，打开 Mac 正常入口，验证项目已有 reviewer 官方 ID 的根命中；若一条本轮有必要的原端评审随后新增，再手动刷新并核新 ID。已有 reviewer 可单独验证“既有根命中”，不能代签动态新增。核查未受授权的项目不会在 UI/诊断出现，不能为查负例触碰其他真实项目。如无已批准的对照，使用专属合成目录作反例并明确证据等级。无意义模型任务及任何跨项目邀约均不用于造样本。
- [ ] 跑 npm run test:catalog:mac 的明确授权模式、npm run test:unit、npm run typecheck、npm run lint、npm run format:check、npm run build、npm run test:electron、npm run test:ui、npm run test:recovery。实际 UI 验证选根、翻页、撤权、重开/重启和 F0 成员/收件人。SDK 误吞空、原端子项未支持、档案/最新样本未证分别记实际结果。
- [ ] 提交「验证 Mac 会话目录的原端根并记录覆盖范围」（无真实命中则不作该完成声明）。由项目协调者组织独立审查/同版确认，按已有授权走正常 PR、候选 CI、实际 main CI、附注 checkpoint；数据库/供应商历史未迁移，无需回退用户数据。后续根/子/新增全链继续列独立缺口。
