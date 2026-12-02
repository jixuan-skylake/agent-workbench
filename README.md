# Agent Workbench

面向 Mac 的多 Agent 项目工作台。当前 F0 提供本地连接登记、项目和成员管理。可从源码运行 Electron 桌面应用。

## 当前可以做什么

1. 在本地登记 Agent 的渠道和显示名，登记后显示「尚未连接」。
2. 选择项目文件夹，在已登记的连接中选成员，并指定唯一的主 Agent。选择 Codex 时，主输入区显示「发送给 Codex」。
3. 为其他成员分配开发、审查或测试职责。项目创建后可在本地添加成员，查看其他成员也会保留原主输入区收件人。
4. 重启后从本地 SQLite 恢复项目和成员。待确认的本地操作按原请求查询回执；查无回执时界面保留记录，由用户清除后才能重新操作。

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

首次安装、构建及启动可能下载 npm 依赖、官方 Electron 头文件和运行时。本地项目功能无需供应商凭据。F0 以源码运行交付，发行安装包、签名、公证、自动更新和手机端在后续范围。[开发协作与 CI](CONTRIBUTING.md)

## 产品方向

选择同一项目文件夹后，目标是聚合 Codex、Claude Code、DSH Desktop、Kimi Work 在该目录的已有、新建和子 Agent 会话。优先验证只读发现与展示，再交付主 Agent 新会话发送和后续授权协作；旧会话继续与接手分别验收。F0 尚未实现供应商会话聚合。[同目录会话聚合需求](docs/superpowers/specs/2026-12-02-directory-session-aggregation.md)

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
