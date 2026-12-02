# Mac 项目会话目录与 Claude 根列表 · V2

基线 92adc9219d90628b9e49b779df04136a5fc2f9c8。项目已确认同一目录聚合已有、新建和子会话，先做 Mac。本次第一项真实价值，是在工作台看到 Claude Code 官方接口返回的同项目既有根会话，并能在原客户端有新会话后刷新找到它。原端对照通过前只能称候选。子会话、全量原端历史、工作台新建/发送分别验收。普通消息收件人仍由 project.coordinatorMemberId 唯一确定。

## 产品界面

在当前项目页面增加「会话」，分别展示 Claude Code、Codex、DSH Desktop、Kimi Work 及最近观察时间。未授权前不读源；点击「允许读取根会话」进入该项目与来源专属的原生授权说明；确认后可点「刷新」和「加载更多」。Claude 行只显示短 ID、可核时间与归档是/否/未知。根列表始终注明「按 Claude SDK 的目录分类；完整性未证」。选中/查看根、过滤已加载记录、加载更多、刷新不改变项目成员、主输入区或写回执。用户撤权/离开目录立即清掉本视图。离开再进需重新允许；完整退出不保存目录历史。

页面报告已展示的唯一项数、哪些入口尚待接入、已加载范围及错误；未加载、SDK 返回空和无会话是不同情况。空页文案为「这次查询没有返回可展示的根会话，历史完整性未证」；同页混入越界/无 cwd/格式错误时按原因标部分，不向页面披露被排除项的 ID、路径或标题。状态不推断原客户端仍运行、离线或已停写。加载更多按当前视图追加，归档筛选只筛「已加载」；重刷发起新代次并重新观察，数据变化期间可能跨页重复或遗漏。未再出现不构成删除事实。

## 公共契约、进程与授权

新增 src/shared/catalog.ts，纯 TypeScript 供 Mac 和以后 Windows/TUI 共用；新增 src/catalog/ 放作用域、分页、过滤的纯核心，均不 import Electron、React 或 SQLite。主进程复用既有可信 URL/mainFrame/window owner、getProject 和 inspectDirectory/verifyDirectory。SQLite utility 保持原 schema 1/Provider/回执及 WAL 边界。供应商读取用另一按需 utility；数据库通信超时会停用整个 CoordinatorClient，禁止将慢供应商调用挂在同一 client。原生 Mac 确认和 worker 管理留在 main。无 daemon、监听端口或跨平台重写。

下列方法仅接受列出的普通数据对象；R<T> 为 Promise<Result<T>>。UUID 为不透明令牌或经过严格验证的项目标识。n 为每文档非负安全整数。Source 四值 codex、claude-code、deepseek-harness-desktop、kimi-work。

    openCatalog({projectId: UUID, n: number}): R<{viewId: UUID, sources: SourceState[]}>
    closeCatalog({n: number}): R<null>
    grantCatalogSource({viewId: UUID, source: Source}): R<{granted: boolean, state: SourceState}>
    revokeCatalogSource({viewId: UUID, source: Source}): R<{state: SourceState}>
    readCatalog({viewId: UUID, source: Source, mode: "refresh"} |
                {viewId: UUID, source: Source, mode: "next", continuation: UUID}): R<CatalogPage>
    onCatalogInvalidated((notice: {viewId: UUID, source: Source, state: SourceState}) => void): () => void

SourceState 为 source、status、reason|null、revision。status 为 unavailable/ungranted/idle/reading/partial/interrupted；本版没有“已完整”。CatalogPage 为 {viewId,state,rows,observedAt,continuation,coverage}，observedAt 是最近一次取得合法源页的 UTC ISO 时间，无观测为 null；continuation 为后台签发的 UUID 或 null。行含 key、displayLabel、updatedAt|null、archived:"yes"|"no"|"unknown"。每 refreshEpoch 单独以原生完整 UUID 去重和分配不透明 key；同 UUID 跨页复用 key，不重复返回。新根的 displayLabel 为前 8 个 UUID 字符加「· 本轮序号」，序号从 1 起按可信侧首次接纳递增。两页同短前缀仍能区分，已展示行无需回写。新 refresh 清选择、key 表和计数；旧 key 不复活。coverage 为 {pageRawCount,pageExcludedCount,pageDuplicateCount,totalScannedPages,totalScannedRawRows,totalVisible}，均为有界非负整数。每页 raw = excluded + duplicate + 新 rows.length，包含跨页重复。未获取新合法页时三个 page 计数为 0；属于清屏失效时累计计数也归零。覆盖的计数只针对本次 SDK 返回和可信投影，不推导磁盘上排除的文件数。不传排除行的标识/文本。除失效通知外无广播供应商数据的通道。

1. 服务端以 (documentOwner, projectId, viewId, directoryIdentity, sourceInstance, grantEpoch, refreshEpoch) 绑定一次视图。入口/离开在首次 await 之前升导航水位，过时 n 不重开；React 本地同步清屏，与同文档导航相匹配。文档 reload、render-process-gone、destroyed 或数据库服务失效均清理。其他窗口、旧 A→B→A、重用的 F0 DirectoryLeases 和服务端未签发的 token 一律无效。
2. sourceInstance 精确定义为本机默认 Claude 配置根的 {configRoot,device,inode}（规范路径和 bigint dev/ino 的十进制字符串）。以 os.homedir()/.claude 为原始路径实时 realpath/stat，确认是可读/可搜索目录；不列目录内容。确认前后、发页前后重复从原始路径比对三项，来源变化、配置根缺失或无法核实时零新增调用并清屏。主进程只用 Object.hasOwn(process.env, fixedName) 判断 CLAUDE_CONFIG_DIR、CLAUDE_CODE_PROJECT_DIR_NAME 两个固定键；任一存在（含空值）即 scope-unverified，值不取、不记录，不枚举环境。

   新 grant 使用可信原生确认框描述本机默认 Claude 历史 profile、当前登记规范目录、SDK 在分类时可能瞬时读取对话片段、只展示根身份/时间/归档、不会转给其他供应商。本版只支持固定默认本机 profile，不把昵称/UUID 当成账号归属证明；自定义或无法界定、跨账号的限定授权不启用。明确 source/profile 与目录分类的授权，不声称系统层来源隔离。原生授权说明提示本人在其他 App 输入秘密前撤回。V2 的实际产品入口是手动撤权；captureLock 事件为可信测试注入，F0 没有自动发现其他 App 秘密输入的事件。测试锁触发时使相应来源立即失效。已在本人秘密输入阶段的人工验收暂停。
3. 原生确认前后及每次分页调用前、返回后均核当前规范目录 canonical/device/inode、sourceInstance、文档/授权/刷新代次和 capture lock；同 JS turn 完成最后核验与发布。旧 v1 只存规范 rootPath，不能追认当初所在目录对象；绑定从本次确认才生效。取消/撤权/重新打开使未完成的老对话框失效。注册 token 不能授权读历史。当前绑定只接受一种已核规范拼写；不自行查别名/解析来源返回的其它路径。目录变化即时在下次检查作废；用户撤权、项目切换、锁、源丢失主动取消/通知清屏。
4. refresh 在途重复请求合并；用户撤权点击时先提升 renderer 自有本地意图序号并清屏，直到相应新 grant 才允许接纳源页。新 refresh 或 revoke 在 next 等待时使其代次失效。每页快照带 revision，preload 通知不传 Electron event。renderer 仅采纳当前 view/source/本次意图和未被失效通知超过的 revision；revision 按 (viewId,source) 从 0 起，每次可见状态跃迁（包括 grant/revoke、启动刷新、页落定、外部失效）严格增加；合并、取消、重复无状态变化的查询不冒增代次。每页与状态回执检查本地意图/当前视图和 revision，双通道更新取较大 revision；相等只接受幂等状态，不重复追加数据。失效通知仅为真正清空而发，不通知普通分页；携带完整净化 SourceState。main 发送前重验窗口未 destroyed、注册 owner、当前主 frame 和 trustedURL；preload 校验 listener 是函数、校验通知白名单形状，每次解绑只撤相应 wrapper。next token 绑定视图/项目/授权/源/快照；一次消费，并发同 token 在途可合并，已消费重放无数据写入。旧响应不能恢复已撤回内容。
5. 初版每源一次在途，打开会话页不自动扫描；每次手动读 25 条（测试可通过构造注入改为 1）。offset 按 SDK **原始返回行数**增加，不能按过滤/去重后个数增加。长度 < limit 停止这次遍历，整页被过滤但达到 limit 仍允许继续；无源水位/有吞错，短页与空页均不能证明完整。源顺序用 SDK 当次顺序，按完整 UUID 去重。每 grant/刷新至多 80 个源页/2,000 次返回行；单页调用 10 秒，投影 IPC 上限 64 KiB。超限返回 partial/budget 或 interrupted；能保留的仅本次合规观测，硬上限不再颁 continuation，重授权后旧标题不恢复。SDK 本地可能先枚举全部候选、批读片段；limit 是结果条数，不是供应商内部 IO/内存配额。SDK 未暴露该调用的 AbortSignal。每页独占自有 helper，正常/异常均以实际 exit 事件设 exitObserved。收到成功回包后暂存净化页、关通信并等最多 1 秒正常退出；正常 exit=0 才可在重核身份后发布。1 秒未退或超时/取消则丢候选页、仅对自有句柄 kill()、再等 1 秒；kill 返回及端口关闭不代表 exit。未确认退出由全局 ClaudeCatalogClient 继续持有句柄，跨撤权、重授、关窗、再次打开和新 owner 都不能 fork 第二个。迟来的真实 exit 才解除屏障。before-quit 同步关新请求并有界等待 ClaudeCatalogClient.close() 和 CoordinatorClient.close() 二者；均确认退出才释放单实例锁。未退保留停用、再次 Quit 重试同句柄。destroyed/dropOwner 取消本窗口读端，Mac 关最后窗口仍遵守同一屏障；不杀用户原端/正常保活 SQLite。

## 错误回执与状态

| 条件 | 公开回执与受限数据 |
| --- | --- |
| 错参数数量/类型、未知 source 枚举或额外键 | Result 失败 VALIDATION_ERROR。 |
| 非可信 frame/文档、未知或跨 owner 的 view/token、无 grant 越权读 | Result 失败 FORBIDDEN，无行。跨视图令牌不透露其归属。 |
| 同文档 n 小于等于现水位；持有人重放已消费/过期页；在途回包已被同视图更新意图抢先 | 分别为 CONFLICT/stale-navigation、CONFLICT/stale-page、CONFLICT/stale-operation；被撤权/失去 owner 则 FORBIDDEN。旧回包不会以“当前状态”发布旧行。能区分过期与未知的游标只在本视图有界发行记录内识别，未知仍 FORBIDDEN。 |
| 项目不存在/SQLite 服务不可用 | openCatalog 分别返回 NOT_FOUND/SERVICE_UNAVAILABLE。运行中 SQLite 失效使合法当前视图清空并推送 interrupted/service-unavailable。 |
| 未接入/官方端点缺失/SDK 不存在；来源条件不符；采集锁；用户撤权 | 合法来源操作返回已更新 state（授权入口 granted=false；合法在途 read 若仍属当次意图则为空页），分别 unavailable/not-integrated、unavailable/endpoint-unavailable、unavailable/sdk-unavailable、unavailable/scope-unverified、ungranted/capture-locked、ungranted/null。无当前 grant 的伪造 read 仍走 FORBIDDEN。 |
| 找到合法源页/已知翻页变动/达硬限额 | read 成功，partial/partial-coverage、partial/changed-while-paging、partial/budget；保留已核行、计数，硬限停止签页。 |
| helper 请求超时或正常回包后未在宽限退出；异常断线（含候选回包后非零退出）；畸形字段、rawCount>limit、投影超过 64 KiB | 当前 read 返回成功的空增量，state 为 interrupted/timeout、interrupted/transport-lost、interrupted/invalid-response；清空受限行、计数和 continuation，通知失效并须重授。 |
| 可证认证/额度/供应商拒绝，其他未分类故障 | interrupted/auth-required、interrupted/quota、interrupted/provider-refused 或 interrupted/source-error，清空并通知。只返回有限原因，不反射原始异常。 |

用户取消原生确认是成功回执 granted=false，维持原状态；正在确认时撤权使旧确认失效。处理外部失效时应主动发通知；若旧 RPC 已过期按前述 FORBIDDEN/CONFLICT 回，无需靠旧 RPC 附带新状态。相同 navigation 水位不能多次执行开关。既有 F0 错误语义不变。

## 首个来源和未接入口

采用未修改的官方 @anthropic-ai/claude-agent-sdk@0.3.334。作为源码运行阶段精确锁定的运行依赖，构建将官方包 external，独立 utility 的模块按需 import，主进程、renderer 和 SQLite utility 均不 import SDK。npm 锁记录官方完整性、peer/平台可选包；源码构建不复制或改写厂商实现。第三方说明保留发行件原许可说明/商业条款及上游链接，Apache-2.0 限于本项目；预编译安装包携带厂商软件的权利与体积另验。根入口静态可见的环境/Zod 等初始化仅发生于独立 helper。helper 使用自有受信资源目录作为 cwd；向 utilityProcess.fork 显式传全新 env，仅 LANG=C 和 CLAUDE_CONFIG_DIR=已核 configRoot，不继承大环境、不设 HOME/CODEX_HOME。OS/Electron 可能注入运行键。smoke 只核宿主构造键集合、受控测试哨兵未透传、运行时额外键存在性/数量，不读其值或承诺实际 env 总集合恰有两项。不转发 stdout/stderr 正文。

    listSessions({dir: canonicalRoot, includeWorktrees: false,
                  includeProgrammatic: true, limit, offset})

这是唯一允许的生产供应商方法。helper 只取 sessionId、cwd、lastModified、archived；要求合法 UUID 和 cwd 字符串精确等于已授权规范路径；缺 cwd、相对/前缀/下级/其他 worktree 全排除。不取 summary、customTitle、firstPrompt；整 SDK 行在 helper 内瞬时存在，任何频道不传回原行或未筛标识。返回供应商原行计数、已核行及有限原因，不传原始路径。lastModified 按固定类型的有限 epoch 毫秒校验，Date 时间裁剪有效才转 ISO，NaN、无穷及越界返回 null。档案字段缺失保守记 unknown。SDK 可按传入目录回填 cwd、处理迁移/自定义桶，且对不可读文件可能吞错：页面的目录依据始终是「SDK 归类」，没有独立历史目录凭据。固定版 sdk.mjs（SHA256 73c3083fa7bc763af4845b104fd142a544ee3ee1165c474143dd82788e27a2fc）的 As/Ye 对 macOS realpath 用 NFC，La 将每个非 ASCII 字母数字 UTF-16 码元映成一个连字符；Na 在清洗后长度超过 200 时截到 200 并附哈希，Er 在该分支可能枚举同前缀桶。纯门函数检查授权绝对 canonicalRoot 的 NFC 拼写的 JS .length，必须 <=200，恰好 200 可过、201 零调用；Unicode 代理对按两个码元计算。这里只为判断 SDK 长度边界而规范化；接纳 SDK cwd 始终按原授权路径精确字符串相等，不作 NFC/别名修复。未核过的发行版不能沿用此判定。

授权框明示 SDK 可能读取项目桶内原始片段；短路径中斜线/标点等可能编码为同名桶，历史设置也可能形成共享桶或迁移归类。工作台不能靠该目录路径排除这些情况，不检查私库/设置/ENV 内容。只有用户同意「上述默认 profile 的 SDK 项目分类读取」才可启动；若只授权操作系统物理目录的独占历史、只授权特定账号或未同意可能的片段读取，零调用，显示 scope-unverified。不能承诺前端过滤限制了 SDK 已经发生的读取。


TS 0.3.334 的 listSubagents、Python 0.2.189 对应接口均缺“禁止跨 worktree”选项；指定根缺失、为空、无权或两次调用间变化时会回查其他 worktree。子查询、子消息、直接父边本版禁用。Codex 0.173 下载物完整性已核，但未运行；CLI 入参分发前可加载 profile 的 .env 和处理临时 helper 目录，启动服务还可能初始化或恢复 SQLite。已检查官方 control socket 元数据，目标当时不存在，未连接；先标「官方读端不可用」。后续仅在现有可信官方端点可用、协议/初始化及通知范围实证后，考虑用标准 Unix socket 接官方字节转发协议；绝不为探测而开默认 server、修索引或接 Desktop 私有 IPC。DSH Desktop 和 Kimi Work 原入口各自待核。

## 验收和后续

纯契约+合成适配器通过只计目录基础。随后使用获准精确工作树的已结束原 Claude reviewer 会话，或同项目另一次确有需要的真实评审，其官方 sessionId 作为独立原端样本。样本 ID 和本机绝对路径仅留私有台账。本人明确知悉 SDK 实际读取范围/无采集锁后，工作台实窗刷新并核相同源 UUID（在主进程仅当 !app.isPackaged、NODE_ENV=test、现有 --workbench-test-user-data 指向测试专属绝对目录三者同时成立时挂只读 matchCatalogRoot(viewId,source,expectedUuid):{matched:boolean,count:number}，来源/当前有效授权/UUID/活跃范围在 main 重新校验。仅经 Electron 测试 harness 的 main evaluate 访问，未授权返回 matched=false,count=0；不经 preload、不返回行/其他 UUID/路径，撤权立即退为空。生产或缺任一条件时函数本身不存在）。一次已知根命中只证明样本命中；刷新新根、归档或反例没取得原端证据的项分别待验。在获准隔离环境验证导入/根列表无模型、无原端更改，合成 InMemorySessionStore 通过单列。不能为凑样本制造模型任务。根列表真实通过可独立交付；原入口已有/新增/子项的整链仍待子查询硬范围门。

后续再验证 Codex、DSH Desktop、Kimi Work 和 Claude 子项，之后才做主 Agent 新会话及发送。Windows 桌面和以 Linux、VS Code 集成终端为主的首版交互 TUI 分开实施和验收。未来跨项目预约时间或申请共享 App 焦点，须先取得本次对象、原因和范围的用户同意。项目内实行单写者、独立审查测试、候选及 main CI、附注节点和连续整改规则。

运行依据：已完成 import-only/外部 InMemorySessionStore 的 7 组契约（报告 SHA256 564b419bb8d77124c964c2596e58068ad0304138829e10b245d8be4ffbf991d6）。17 次 Node 进程采样均未见子进程或 INET FD；采样不能排除瞬态活动，未做 OS 网络隔离。本机 local 默认 profile、原端对照、Electron utility 实际加载与退出仍分开验收。
