# Agent Workbench 开源实现参考

研究日期：2026-12-02。本文根据本项目 README、PRODUCT-BRIEF、INTEGRATION-NOTES、AGENTS，以及官方 GitHub 仓库实际源码编写。

**证据边界：只读调研，未下载或执行陌生代码、未安装依赖、未运行这些应用或其测试，也未测量实际帧率与流畅度。** 下文描述的是源码机制与文档陈述，不是本项目已实现能力或运行验收。

结论：以 Emdash 的桌面执行与恢复机制为主要参考，结合 1code 的细粒度消息状态、vibe-kanban 的增量事件与 Diff 流；Agent 协作协议由本项目独立设计。用户已选择本项目采用 Apache-2.0；本文不执行许可证文件或其它项目配置变更。

## 已核仓库与固定版本

| 仓库 | 默认分支完整 SHA | 实际许可证与维护边界 |
| --- | --- | --- |
| [generalaction/emdash](https://github.com/generalaction/emdash) | `main`：`291ce388a499b5252c271c549876ed9a4516fc48` | [LICENSE.md：Apache-2.0](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/LICENSE.md)。当前 README 名称为 Emdash Classic。 |
| [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) | `main`：`85f224ca8c2b5789f9f0c3a0e0478407a143dad7` | [LICENSE：Apache-2.0](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/LICENSE)。[当前 README 明确宣布 sunsetting](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/README.md)。 |
| [21st-dev/1code](https://github.com/21st-dev/1code) | `main`：`9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e` | [LICENSE：Apache-2.0](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/LICENSE)。官方仓库本次元数据为 `archived=true`；该提交说明为从私库同步桌面源码。 |
| [iOfficeAI/AionUi](https://github.com/iOfficeAI/AionUi) | `main`：`e108b6b56b1a6eb99a00904878d0582f657b2908` | [LICENSE：Apache-2.0](https://github.com/iOfficeAI/AionUi/blob/e108b6b56b1a6eb99a00904878d0582f657b2908/LICENSE)。当前仓库不包含完整 Agent/会话后端，见下文。 |

以上版本通过官方 GitHub 默认分支与分支提交响应核对；维护状态只是本次观察，后续采用前须重新核对。Stars 与下载量不作为质量或流畅度验收依据。

## Emdash：主要桌面参考

Electron 主进程负责执行与系统能力，React 桌面壳组织页面，独立 `packages/core` 承担运行时，`packages/chat-ui` 使用 SolidJS。Git worktree、PTY、Agent 会话、Diff/PR 没有全部混进聊天组件。[架构说明](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/agents/architecture/overview.md)、[聊天架构](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/chat-ui/ARCHITECTURE.md)

### 关键源码与可借鉴机制

- `Virtualizer` 用 Fenwick 树维护行高，`setSize`、`findIndex`、`range` 为对数复杂度，避免历史越长，每个 Token 触发的布局计算越重。[源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/chat-ui/src/core/virtualizer.ts#L1)
- `createFrameScheduler` 只在有工作时安排 rAF，按 read → animate → write 分阶段，避免 DOM 几何读写交错；空闲休眠，并有异常后的重新调度、最多六帧收敛和重新挂载恢复。[源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/chat-ui/src/components/engine/frame-scheduler.ts#L1)
- 聊天架构使用稳定 Markdown Block 引用、分层测量缓存，活动回合与稳定历史分离。只为增长的内容重新测量，是值得学习的原则；本次没有独立测量其性能收益。[架构说明](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/chat-ui/ARCHITECTURE.md)
- `createTranscript` 区分已提交历史、活动回合和等待权威历史确认的暂留回合；拒绝退休 generation、落后的 historyRevision，避免重连时旧数据复活，也不由界面自行推断工具已完成。[源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/chat-ui/src/state/transcript.ts#L263)
- `PtySession` 有 disconnected / connecting / ready；启动期间输入只在内存有界保存，限制 8192 字符、30 秒，发生断档则拒绝拼接重放；终端自动生成的回复不进入用户输入缓冲。连接好后先恢复尺寸与输入，再发布 ready。[源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/apps/emdash-desktop/src/core/features/terminals/api/browser/pty/pty-session.ts#L8)
- `PtyRegistry` 按 key 管理会话与正在创建的 claim，区分 replaced / disposed 取消原因，处理创建过程中被替换或释放的竞争。[源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/core/src/services/pty/api/pty-registry.ts)
- `ConversationHandle` 明确区分 closed、suspended、materializing、active、stopping、killed，使用 epoch、AbortController 和生命周期 lease 管理过期激活与停止。[源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/core/src/runtimes/acp/node/runtime/conversation-handle.ts#L23)
- 官方已有“附件验证后才接受”“接受不等待供应商整轮完成”“入队只确认一次”等测试设计，可转化为本项目回执验收场景；本次仅阅读，未执行这些测试。[测试源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/core/src/runtimes/acp/node/runtime/prompt-acknowledgement.test.ts#L8)

### 不应直接照搬

定制文本预排版、SolidJS 投影与测量缓存较复杂。首版优先成熟虚拟列表、细粒度订阅和帧合并，用实际性能证据再决定是否自建布局引擎。

文档也可能滞后：聊天架构文档的 overscan 写 12/3，当前 `ChatRoot` 实值为 leading 20 / trailing 8，采用时应以源码为准。[当前源码](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/packages/chat-ui/src/ChatRoot.tsx#L99)

README 说明某些 CLI 的生命周期 hooks 会写入 Agent 用户配置。该项目行为不能直接视为本项目已获同样配置修改授权。[README](https://github.com/generalaction/emdash/blob/291ce388a499b5252c271c549876ed9a4516fc48/README.md)

## vibe-kanban：增量同步与实时 Diff

Rust 服务组织进程、数据库与 Git，Web 前端消费标准化会话及 JSON Patch。

- `stream_execution_processes_for_session_raw` 先发送初始快照，再 Ready，最后实时更新；前端 `useJsonPatchWsStream` 用 Immer 结构共享，仅改变 Patch 命中的引用，带去重钩子、1–8 秒退避和明确 finished 终态。[后端](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/crates/services/src/services/events/streams.rs#L15)、[前端](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/packages/web-core/src/shared/hooks/useJsonPatchWsStream.ts#L29)
- `ConversationListContainer` 把稳定历史虚拟化，活动流式回合留在非虚拟尾部，减少不断增长的末尾行频繁测量、卸载和跳动。[容器源码](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/packages/web-core/src/features/workspace-chat/ui/ConversationListContainer.tsx#L406)
- `useConversationVirtualizer` 使用 semanticKey、实测行高、overscan=8；仅对视口上方完整离开的行补偿高度，用户向上滚动则解除底部锁定。[源码](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/packages/web-core/src/features/workspace-chat/model/useConversationVirtualizer.ts#L160)
- Diff 流使用文件监视与 Git 事件去抖、mtime/size 记录，昂贵 Git 计算放入 `spawn_blocking`；Git 元数据监视采用 200ms 去抖，并有周期性 reconciliation。[源码](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/crates/services/src/services/diff_stream.rs#L192)

不能把它的日志流直接作为本项目可靠派工账本：`MsgStore::history_plus_stream` 当前先取历史、再订阅，广播落后只记录并跳过；函数本身没有持久游标或缺口补偿。源码层面有需额外处理的衔接窗口，本次未运行复现，不能冒称已证实际丢消息。[源码](https://github.com/BloopAI/vibe-kanban/blob/85f224ca8c2b5789f9f0c3a0e0478407a143dad7/crates/utils/src/msg_store.rs#L100)

其当前 sunsetting 状态意味着它适合作为固定版本设计资料，不能据此承诺未来持续维护。

## 1code：React 多会话状态

源码依赖显示 Electron、React、tRPC、better-sqlite3、node-pty，UI 同时采用 Jotai 和 Zustand。[package.json](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/package.json)

`message-store.ts` 的局部设计值得参考：

- `messageAtomFamily` 给每条消息独立 atom，键包含 `subChatId:::messageId`，避免多分屏串缓存。
- `messageIdsPerChatAtom` 保持列表结构独立，流式文本只更新当前消息。
- `textPartAtomFamily` 与 `messageStructureAtomFamily` 分开订阅文本和工具结构；Token 增长无需整张消息卡及全部工具子组件重渲染。[源码](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/src/renderer/features/agents/stores/message-store.ts#L27)
- 队列按 subChat 隔离，`popItem` 原子返回并移除，错误可 `prependItem`；它是前端队列参考，不能替代服务端已消费回执。[源码](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/src/renderer/features/agents/stores/message-queue-store.ts#L11)

不可照搬其业务默认：`streaming-status-store` 缺状态时默认 ready，本项目断线或未知须明确 unknown；`removeWorktree` 默认传 `--force`，不符合本项目保留未提交资产、归档与删除分离的要求。[状态源码](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/src/renderer/features/agents/stores/streaming-status-store.ts#L33)、[worktree 源码](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/src/main/lib/git/worktree.ts)

官方库已归档，不能把 README 的云端、后台 Agent 和商业服务介绍直接当作公开桌面源码可独立复现的承诺。[README](https://github.com/21st-dev/1code/blob/9f1bc76fa4372c18c565b5a4f8daf38ae3595f0e/README.md)

## AionUi：平台解耦参考与后端边界

当前官方架构明确为 React Renderer、Electron Main、独立 aioncore 后端三个运行时。系统能力走 preload IPC，产品数据直接走本机 HTTP，同一 Renderer 可跑 Electron 或 WebUI。这适合本项目以后增加手机入口。[架构说明](https://github.com/iOfficeAI/AionUi/blob/e108b6b56b1a6eb99a00904878d0582f657b2908/docs/architecture/overview.md)

会话、Agent、模型、数据库已经由另一个仓库构建的 aioncore 二进制负责，当前公开仓库不包含这些实现。本次未核到那个后端仓库及许可证，不能宣称后端闭源，也不能把当前 AionUi 的 Apache 许可证外推给它。

当前 `MessageList` 可参考历史分页后按新增高度恢复阅读位置；不能凭仓库宣传认定消息列表已经虚拟化。[源码](https://github.com/iOfficeAI/AionUi/blob/e108b6b56b1a6eb99a00904878d0582f657b2908/packages/desktop/src/renderer/pages/conversation/Messages/MessageList.tsx#L555)

## 对 Agent Workbench 的建议

以下是基于阅读形成的设计建议，尚未成为实现或完整批准方案。

1. **执行与界面分离。** 本机协调服务拥有任务、进程、恢复与持久账本；桌面 UI 是订阅者，关闭面板不等于停止 Agent。
2. **控制事件可靠、显示事件可合并。** 派工、审批、接手不能丢；流式 Token、工具日志可按帧合并。事件至少含 project/member/session/task ID、event ID、单调序号和因果 ID，重连按游标补齐。
3. **回执分层。** queued、accepted、started、finished、independently_verified 分开；供应商不可得字段保持 unknown。
4. **新成员按权限领取摘要与契约。** 由受控工具读取共享事实。这四个产品的多 Agent 并排运行，不能直接证明已满足本项目主协调者跨供应商派工、成员互相发消息、运行中加入的完整业务语义。
5. **同范围单写者。** Worktree 提供文件隔离，不能自动替代任务归属、停写确认、接手与集成协议。
6. **首版性能顺序。** 消息粒度订阅 → 稳定 key → 虚拟历史与稳定流式尾部 → 帧合并 → Diff 去抖与后台计算；先测真实长会话，再投入定制文本引擎。
7. **真实用量分渠道。** 不因其它产品显示 Token、费用，就假定能取得所有桌面订阅的余额、五小时与周额度；来源和更新时间需要单独建模。

## 开源许可与引入记录

用户已选本项目 Apache-2.0。四个仓库本次实际顶层许可证均为 Apache-2.0。若复制或修改其代码后分发，应随附许可证、保留相关版权/专利/归属声明、明确标记修改文件，并保留所采用分发物中适用的 NOTICE；该许可证不自动授予商标使用权。义务来自各仓库上表固定版本 LICENSE 的第 4、6 节。

建议维护来源清单，逐项记录仓库、完整 SHA、文件路径、采用范围、修改内容与许可证，分发包保留适用的 THIRD-PARTY-NOTICES。

本次未审计所有传递依赖、字体、图片、SDK 与供应商二进制许可证，也未验证账号认证和再分发条件。Apache 源码许可不等于 Claude、Codex、DeepSeek 或 Antigravity 的订阅接入、商标、二进制打包分发已获许可。最终义务须按实际引入内容核对。

## 未做事项

- 未安装或执行以上应用与测试，未作运行性能排名。
- 未读取秘密、ENV 正文、私有会话库或现有账号配置。
- 未编写产品代码、未修改技术栈或 Agent 接入规则。
- 未因其它产品的宣传把同类目标写成本项目已实现能力。
- 本报告收尾保存仅新增本文，未提交 Git，未操作 Pen。
