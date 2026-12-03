# Agent Workbench

面向 Mac 的多 Agent 项目工作台。可从源码运行 Electron 桌面应用，管理本地项目与成员，并在项目中查看 Claude Code 根会话目录候选。Codex 会话目录读取已完成接线，但在此版本默认关闭。

## 当前可以做什么

1. 在本地登记 Agent 的渠道和显示名，登记后显示「尚未连接」。
2. 选择项目文件夹，在已登记的连接中选成员，并指定唯一的主 Agent。选择 Codex 时，主输入区显示「发送给 Codex」。
3. 为其他成员分配开发、审查或测试职责。项目创建后可在本地添加成员，查看其他成员也会保留原主输入区收件人。
4. 重启后从本地 SQLite 恢复项目和成员。待确认的本地操作按原请求查询回执；查无回执时界面保留记录，由用户清除后才能重新操作。
5. 在 Mac 的项目「会话」页手动允许 Claude Code SDK 读取，再点「刷新」。每页至多观察 25 项来源记录，展示符合目录范围的根会话短 ID、更新时间和归档状态。可选中一行、加载更多、筛选已加载记录或撤回权限。
6. Codex 卡片在此版本显示「此版本默认关闭 Codex 读取」，不能授权，也不检查或启动 Codex 组件。接线、原生授权框和合成验收入口已准备，真实 profile 读取须完成最终审核和本人授权后另行启用。[Mac Codex 会话目录验证说明](docs/development/CODEX-CATALOG-VALIDATION.md)

F0 的发送控件保持禁用。供应商认证、模型消息、任务派发、执行会话接管和用量读取尚未实现。新增成员只更新本地项目记录。

![项目主会话设计](design/exports/v0.1/03-project-conversation.png)

图为静态 Pen 设计，其中消息、连接状态和用量均为合成示例。

## 从源码运行

使用 `.node-version` 固定的 Node.js 24.23.0，将安装目录的 `bin` 放在当前 shell 的 `PATH` 前面。macOS 源码构建需要 Xcode Command Line Tools 和 Python 3。使用锁定依赖并构建后，在普通终端启动可见窗口。

```bash
node --version
npm ci --ignore-scripts --registry=https://registry.npmjs.org
npm run build
npm start
```

macOS 上关闭最后一个窗口后，应用仍在运行。再次执行 `npm start` 会打开原有工作台。重新构建前，请用 `⌘Q` 完整退出应用。F0 源码构建需要更新主进程、协调进程及原生模块，运行期间不支持重新构建。

首次安装、构建及启动可能下载 npm 依赖、官方 Electron 头文件和运行时。CI 中 Claude SDK 的平台依赖安装占用约 400 MB 磁盘空间，实际下载量随平台与缓存变化。本地项目功能无需供应商凭据。本阶段从源码运行，发行安装包、签名、公证、自动更新和手机端在后续范围。[开发协作与 CI](CONTRIBUTING.md)

## Mac 会话目录验收

原生授权框列出本机默认 Claude 历史目录和项目目录。SDK 以项目分类读取，期间可能短暂读取对话片段；路径编码同名、共享或迁移历史也可能落入该分类。每次只为当前项目视图授权。离开、撤权或重启后，需要重新允许。发现结果是有界的本次观察，短页或空页无法证明完整性。

`npm run test:catalog:mac` 在构建后运行闭合的合成根会话测试。它使用隐藏窗、独立应用资料和空的合成来源目录，覆盖刷新、分页、选择、撤权和重开。独立的 Electron 烟测使用实际 SDK 对空 profile 检查读取协议和进程退出。PR9 已在本机对本项目实际验收 Claude 的单个既有根会话：授权后命中，撤权后清除。这不代表所有分类均已验证；新增根、归档对照、直接父子关系和运行态仍未验。

Codex 当前只有：官方组件在合成空 profile 中的接口与退出验证（G1），以及合成候选的隐藏窗口验收入口 `node tests/ui/codex-catalog.spec.ts`（G2）。真实 profile 读取（G3）和原端分类对照（G4）尚未进行，不能据此认为 Mac 上的 Codex 会话已全部打通。

本机对照要先取得本人对本次项目及 SDK 实际分类范围的明确同意，并确认没有秘密输入或其他采集锁。协调者在私有目录准备权限为 `0600` 的 JSON 文件，字段为 `sdkClassificationApproved`、`projectPath`、`expectedUuid`、`expectedUpdatedAt` 和可选的 `expectedArchived`。前者须为 `true`，目录用获准的绝对路径，UUID 与更新时间从独立的原端记录取得。更新时间使用 UTC ISO 格式，原端明确未知时填 `null`。已知的归档状态可填 `yes`、`no` 或 `unknown`。完整 UUID、路径和样本文件仅留本机私有台账。

在专属终端将 `WORKBENCH_CATALOG_REAL_CONFIG` 指向该私有文件，执行 `npm run test:catalog:mac -- --real`。在可见窗口亲自选择批准的目录，再核对原生授权框并决定是否继续。对照只输出此次单一样本结果。如果已加载的多条根记录共用短 ID，只报告完整 UUID 是否命中，本次行的时间、归档或选中状态无法独立确认。

本机样本使用默认 Claude 来源。运行验收前，请移除当前终端中的 Playwright 调试变量 `DEBUG_FILE`、`DEBUG`、`PWDEBUG`、`npm_config_pwdebug` 和 `npm_package_config_pwdebug`。变量即使为空也会阻止验收。缺少当次批准或目标时，命令报告「真实验收未执行」。[Mac 会话目录规格与验收边界](docs/superpowers/specs/2026-12-02-mac-session-catalog.md)

## 产品方向

选择同一项目文件夹后，目标是聚合 Codex、Claude Code、DSH Desktop、Kimi Work 在该目录的已有、新建和子 Agent 会话。优先验证只读发现与展示，再交付主 Agent 新会话发送和后续授权协作；旧会话继续与接手分别验收。[同目录会话聚合需求](docs/superpowers/specs/2026-12-02-directory-session-aggregation.md)

连接、项目成员、发现的会话及任务职责分别管理。发现历史会话不会自动添加成员、共享上下文或改变主输入框收件人。Codex 官方 App Server 与 Claude 官方历史接口是先行验证候选；DSH Desktop 和 Kimi Work 的原入口读取能力仍待证明，不以其他客户端抵数。[主 Agent 协作工作流提案](docs/superpowers/specs/2026-12-02-main-agent-workflow-design.md)

## 项目资料

- [F0 验证说明](docs/development/F0-VALIDATION.md)
- [产品需求起点](docs/PRODUCT-BRIEF.md)
- [接入调研索引](docs/INTEGRATION-NOTES.md)
- [项目协作约定](AGENTS.md)
- [开源实现参考](docs/research/OPEN-SOURCE-REFERENCES-20261202.md)
- [产品交互审查](docs/research/PRODUCT-UX-REVIEW-20261202.md)
- [Pen 与导出设计索引](design/README.md)
- [首次应用工作包设计](docs/superpowers/specs/2026-12-02-mvp-foundation-design.md)
- [第三方归属](THIRD-PARTY-NOTICES.md)

开源实现调研基于固定版本的源码阅读，未运行参考应用或测量流畅度。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。供应商名称用于描述拟接入对象。参考项目和资源保留各自适用的许可，见[第三方归属说明](THIRD-PARTY-NOTICES.md)。
