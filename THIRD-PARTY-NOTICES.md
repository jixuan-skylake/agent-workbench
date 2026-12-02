# 第三方来源与归属

日期：2026-12-02。本仓库包含需求、研究文档、静态设计和本地项目基础代码。

## 研究引用

Emdash、vibe-kanban、1code、AionUi 的完整提交 SHA、源码链接和许可证见[开源实现参考](docs/research/OPEN-SOURCE-REFERENCES-20261202.md)。Paperclip 与 Paradev 的文档参考见[产品审查](docs/research/PRODUCT-UX-REVIEW-20261202.md)。本次未复制这些项目的源码、图片或应用二进制；引用机制不表示本项目已经采用其实现。

未来引入第三方代码或资源时，必须记录仓库、完整提交 SHA、文件路径、采用范围、修改内容、许可证和适用 NOTICE，随分发物保留必要归属。不将顶层源码许可证外推给另仓后端、供应商 SDK、认证方式、商标或二进制分发。

## 静态设计资源

- 字体：设计使用 Noto Sans SC 与 Inter，由 Pen 字体服务呈现；PDF 含嵌入字形子集，仓库不单独打包字体文件。官方来源：[Noto CJK](https://github.com/notofonts/noto-cjk)、[Inter](https://github.com/rsms/inter)。两者使用 SIL Open Font License 1.1；本仓库保留 [Noto 许可](design/licenses/noto-cjk-LICENSE)与 [Inter 许可](design/licenses/inter-LICENSE)。后续打包字体文件仍需核对实际采用版本的许可。
- 图标：Pen 的 Lucide 图标库，导出图中含其图形，原始设计保留图标名称；适用 [ISC 许可证及 Feather 来源的 MIT 归属](https://github.com/lucide-icons/lucide/blob/main/LICENSE)，完整文本见 [design/licenses/lucide-LICENSE](design/licenses/lucide-LICENSE)。未下载或打包图标库二进制。
- 供应商名称及相关产品名称归各自权利人。设计仅使用文字标识，未使用供应商品牌 Logo。
- 项目名称、任务、提交短 SHA、会话、消息、用量与文件路径均为合成示例。

本项目许可证不代替上述资源的适用条款。Apache 官方文本来源：[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0.txt)。

## 开发与 CI 工具

基础质量检查使用 [Ruff](https://github.com/astral-sh/ruff)、[markdown-it-py](https://github.com/executablebooks/markdown-it-py)、[mdurl](https://github.com/executablebooks/mdurl) 与 GitHub 官方 [checkout](https://github.com/actions/checkout)、[setup-python](https://github.com/actions/setup-python) Action，均为 MIT 许可的开发/CI 工具。版本或完整提交 SHA 与发行文件哈希在配置中固定；当前不将工具打包进产品或复制其源码。应用依赖和分发清单需在实际采用时另行登记。

## 本地项目基础依赖

- [better-sqlite3 13.2.0](https://github.com/WiseLibs/better-sqlite3)（MIT）用于协调进程同步访问 SQLite。其原生依赖包含 [SQLite](https://www.sqlite.org/copyright.html)（公有领域）。此阶段以 npm 安装并在 Node.js 24.23.0 加载；分发原生模块时须保留其适用许可证原文。
- 检查和构建工具包括 [TypeScript](https://github.com/microsoft/TypeScript)（Apache-2.0）、[ESLint](https://github.com/eslint/eslint)、[typescript-eslint](https://github.com/typescript-eslint/typescript-eslint)、[Prettier](https://github.com/prettier/prettier)、[Vitest](https://github.com/vitest-dev/vitest) 和 [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped) 类型声明（均为 MIT），及 [GitHub setup-node](https://github.com/actions/setup-node) Action（MIT）。直接和传递 npm 版本及完整性哈希见 [package-lock.json](package-lock.json)，Action 的版本固定在 CI 工作流。


## 桌面渲染界面

- [React 与 React DOM 19.3.1](https://github.com/facebook/react) 及 React DOM 依赖的 Scheduler 0.28.0 均使用 MIT 许可。构建将三个实际安装包的许可证原文保留在所发布渲染资源的 `licenses/` 下，React 及 Scheduler 源自同一项目。界面仅使用系统可用字体及自身绘制的样式图形。
- [Vite 8.4.1](https://github.com/vitejs/vite) 负责本地静态构建，`@types/react` 19.3.3、`@types/react-dom` 19.3.0 及其依赖 `csstype` 3.2.4 提供开发时的类型定义，均使用 MIT 许可。解析版本与完整性哈希见 [package-lock.json](package-lock.json)。

## Electron 源码构建与自动化

- [Electron 45.5.0](https://github.com/electron/electron/tree/v45.5.0)（MIT）提供桌面运行时。Electron 发布包随附自身及 Chromium 的归属文件，今后分发应用时须保留所选运行时版本的相应许可和第三方通知。
- [Electron Rebuild](https://github.com/electron/rebuild) 与 [esbuild](https://github.com/evanw/esbuild)（MIT）分别用于隔离重建绑定和打包进程入口。[node-tar](https://github.com/isaacs/node-tar) 8.0.5（Blue Oak Model License 1.0.0）用于构建阶段解包已校验的官方 Electron 头文件。
- [Playwright](https://github.com/microsoft/playwright)（Apache-2.0）用于 Electron 原生烟测和桌面自动化。[GitHub upload-artifact](https://github.com/actions/upload-artifact/tree/cf430e030ddbb5b0abf93d22962f4752f3646cd9)（MIT）仅上传合成测试证据。锁定的 npm 文件版本和完整性见 [package-lock.json](package-lock.json)，Action 固定提交见 [质量工作流](.github/workflows/repository-quality.yml)。

## Claude Code 根会话目录

源码运行使用 Anthropic 发布的 `@anthropic-ai/claude-agent-sdk` 0.3.334。独立读取进程从 npm 安装目录加载原版 SDK，只调用项目根会话列表。SDK、依赖的平台可选包及其所含原生程序由 Anthropic PBC 保留权利，使用须遵守发行件随附的许可说明与上游法律协议。本项目 Apache-2.0 仅覆盖项目自身源码。本阶段不分发含该软件的预编译安装包。版本、平台依赖及完整性见 [npm 锁文件](package-lock.json)、[官方发行件](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.334)和[上游适用条款](https://code.claude.com/docs/en/legal-and-compliance)。
