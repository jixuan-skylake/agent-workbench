# F0 本地项目基础验证

F0 实现了本地连接登记、选择项目目录、指定唯一主 Agent、查看及添加成员，以及待确认本地操作的回执查询。成员与项目属性存在 SQLite 中。供应商连接始终未验证，发送、模型执行、计费和会话接管尚未开放。

[首个应用工作包设计](../superpowers/specs/2026-12-02-mvp-foundation-design.md)和[实施计划](../superpowers/plans/2026-12-02-local-project-foundation.md)的获批版本分别为 SHA-256 `465ae3fcb90d79119ece9a20006ef6ad3d0bf2318fed97fb727761ab1e9297d2` 和 `079dd35ab17655a982eaf5f81d370ff4102adcc9df06e12afa9ca8bb0fc53e37`。历史规格和计划保留签核时的原文。当前阶段以本页为准，合入采用[现行协作约定](../../AGENTS.md)。主 Agent 后续工作包各自设计与验收。[主 Agent 协作工作流提案](../superpowers/specs/2026-12-02-main-agent-workflow-design.md)

## 验收矩阵

| 范围 | 验证入口与可观察结果 |
| --- | --- |
| 真实库与幂等 | 两平台运行 `npm run test:unit`。使用真实 SQLite 检查事务、目录与授权约束、成员容量、事件分页、同请求重试、载荷冲突及丢回执时的只读恢复。 |
| 损坏、未来版本与恢复边界 | Node 单测复现 WAL 歧义。无法验证的 WAL 保守返回 `STORAGE_ERROR / wal-unverified` 并保存已有字节，某些正常崩溃留下的歧义也会阻断。macOS Electron 烟测实测持锁、未来 schema、未知 schema 和损坏文件。F0 不自动截断、重置或做完整灾难恢复。 |
| Electron 原生及安全边界 | macOS 运行 `npm run test:electron`，从实际 utility 加载隔离编译的 SQLite，检查 sandbox、限定的 IPC/本地资源、真实错误与回执、进程退出和重启。构建在两平台执行。 |
| 公开界面 | macOS 运行 `npm run test:ui`，覆盖首个项目引导、准确的主 Agent 收件人、同名连接、选目录后的消失与重新选择、成员添加与幂等、消息禁用、项目切换、重启、键盘和 200% 布局，并检查跨项目回执隔离。 |
| 真实进程中断 | macOS 运行 `npm run test:recovery`。对当前测试的所拥有 utility 核对身份后暂停，通过公开界面登记合成连接，确认请求待定与 journal 后终止该进程。实际重启，从同一 profile 看到查无回执、原 journal 字节仍在，SQLite 无新增实体、事件或回执。手动清除后恢复新操作。 |
| 原生交互 | 在隔离数据目录的可见应用中人工测试真实 macOS 目录选择器、宽窗与最小窗、键盘焦点和 200% 缩放，并记录实际窗口与工作区尺寸。 |
| 源码与构建 | 两平台执行锁定依赖安装、类型检查、Lint、格式、仓库/设计导出检查与完整构建。CI 记录实际检出提交，macOS 上传合成 PNG、布局、状态与 SHA-256 清单。 |

## 本机与自动化边界

准确命令见[开发协作](../../CONTRIBUTING.md)。Node 24.23.0 使用随 better-sqlite3 13.2.0 发布的本机预构建。macOS arm64 的实测 Node 模块 ABI 为 137，Electron 45.5.0 自带的 Node 24.22.3 为 150，两者均支持 Node-API 10。模块 ABI 数值的差异本身不足以判定 Node-API 模块不兼容。项目仍分别保留 Node 预构建和经校验的 Electron 隔离构建，且以真实 Electron 加载作为门槛。

Playwright 的 Electron 支持为实验性。自动化使用 sandbox，默认隔离进程和测试资料。公开 UI 测试对原生目录选择器提供合成返回值。自然窗口分别记录外框、客户端、窗口最小值和宿主工作区。宿主工作区小于原生最小值时，以最小值限制外框。按实际 CSS 内容宽度核对布局，另用测试 renderer 的 1440×900 和 1000×700 CSS 视口分别验证宽、窄布局，证据标注为模拟视口。实际目录选择器及可见界面需另验。测试资料不使用真实项目内容、凭据、供应商会话或用量，上传不含测试数据库或原始 journal。[Playwright Electron 文档](https://playwright.dev/docs/api/class-electron)

发行包、签名、公证、自动更新、其它桌面系统运行及手机端不在 F0 验收范围。

## 证据与验收角色

- F0 初版存储曾出现对不确定 WAL 的过度处理和显示名长度边界错误，已进入正式整改。独立复验在相应修复候选核对保全和真实失败行为。
- Electron 接入首稿在两个远端 runner 的安装步骤失败，独立目录权限检查也发现两项失败。后续修正安装流程和授权检查，并原子发布完整渲染代次。原失败与修订分开记录。
- UI 修订基线 `a4d23c282dfa4fa5eb731ccbd5b207c0a1365be1` 有独立 UI 复验以及[双平台 CI](https://github.com/jixuan-skylake/agent-workbench/actions/runs/46826067071)。该运行早于本页新增的 macOS 自动化门。此前协调者在 `482cb44` 已实测原生选择器选择带中文和空格的合成目录并创建 Codex 项目；不覆盖最终提交。旧宿主曾实测宽窗外框 1440×949、最小外框 1000×700 与 200% 内容视口 500×334 CSS px。
- 最终候选的作者检查、独立代码审查、独立测试、协调者人工 UI、具名终审与 GitHub CI 分别记录。最终签核以对应提交的 PR 和实际运行结果为准，文档中的矩阵表示预期检查入口。

用户授权本项目在必要质量门全部通过后自动合入。合入以后复核 main 上真实 CI。
