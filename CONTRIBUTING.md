# 开发协作

F0 桌面应用使用 Electron、TypeScript、React 和 SQLite。Python 3.13 用于仓库质量检查。适用范围和实际验证见 [F0 验证说明](docs/development/F0-VALIDATION.md)。

## 分支与 PR

1. 在 Issue 或任务说明中确定目标、文件范围、接口和验收条件；同一范围只安排一位作者。
2. 从最新 main 创建工作分支。Codex 使用 `codex/` 前缀，朋友可使用自己的用户名或 `feature/` 前缀。
3. 编写实现与必要源码注释，同时补充能检出具体错误的测试。作者自测、独立审查、独立验证分别记录。
4. PR 标题与正文默认中文，说明最终行为、改动范围、验证结果与限制。
5. 用户已授权本项目在必要独立审查、测试、CI 与最终审核通过后自动合入 main。确认检查覆盖当前候选，正常合入后核实 main CI。
6. 每项可单独验收的新进展、功能集成和 Bug 修复保存独立提交与 PR；验证通过的 main 建立 GitHub 附注标签。按[节点与回退约定](docs/development/ROLLBACK-CHECKPOINTS.md)记录准确 SHA、CI 及范围，保留旧节点。

这是项目协作规则。GitHub 是否在服务器强制要求审核/检查，取决于实际分支保护或规则集；本轮没有修改这些设置。具有写权限的协作者在缺少保护时仍可能直接推送或合并，团队成员须遵守上述约定。

## 本地检查

使用 Python 3.13，在自己的虚拟环境安装固定工具；不需要模型账号或 API Key。

```bash
python3.13 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: --require-hashes -r requirements-ci.txt
.venv/bin/python -m ruff check scripts tests
.venv/bin/python -m ruff format --check scripts tests
.venv/bin/python -B -m unittest discover -s tests/repository -v
.venv/bin/python -B scripts/check_repository.py
git diff --check
git diff --cached --check
```

检查器以 Git 索引确定文件集合及内容，读取暂存区 blob，不使用尚未暂存的修改来替代待提交版本。新增或修改文档、链接目标、脚本或资产后，先用 `git add` 把拟交付版本纳入索引，再运行仓库检查；不必先提交。不要为了让链接通过而提交运行数据或秘密。检查器及测试隔离调用者的 Git 环境变量，避免重定向到其它索引。

## 桌面应用本地检查

在自己的工具目录安装 `.node-version` 指定的 Node.js 24.23.0，将其 `bin` 放在当前 shell 的 `PATH` 前面，并用 `node --version` 核对。macOS 需要 Xcode Command Line Tools；Ubuntu 需要 C/C++ 编译器与 make。两者均需可用的 Python 3 供 node-gyp 使用。在全新检出中按与 CI 相同的命令安装和验证。

重新构建前，使用应用菜单或 `⌘Q` 完整退出 Agent Workbench。macOS 上仅关窗口会保留主进程和协调进程。构建会更新部分正在使用的产物，包括 Electron 原生绑定。原子发布仅覆盖当前的渲染资源清单，整应用原子发布与热更新留待发行阶段设计。

```bash
npm ci --ignore-scripts --registry=https://registry.npmjs.org
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run build
```

在 macOS 上继续运行 Electron 检查。检查在 sandbox 开启的合成测试 profile 中运行，测试环境与专用参数共同启用隐藏窗口。

```bash
npm run test:electron
npm run test:unit
npm run test:ui
npm run test:recovery
```

Ubuntu 在构建后复跑 `npm run test:unit`。macOS 在实际 Electron 原生加载后复跑，确认 Electron 产物未覆盖供 Node 使用的 SQLite 绑定。

Node 测试使用锁定的 better-sqlite3 npm 包随附的预构建模块。跳过依赖安装脚本可避免其隐式 node-gyp 下载。桌面构建使用经固定 SHA 校验的官方 Electron 头文件，在隔离目录编译单独的绑定。源码启动或烟测首次需要由固定 Electron npm 包下载本机 Electron 并校验。[npm 安装选项](https://docs.npmjs.com/cli/v11/commands/npm-ci/#ignore-scripts)

## 当前 CI 做什么

[质量工作流](.github/workflows/repository-quality.yml)在 PR、main 更新和手动运行时使用 Ubuntu 24.04 与 macOS 15。两平台都运行以下检查。

- Ruff 格式检查与静态检查，覆盖检查脚本和测试。
- 使用真实临时 Git 仓库验证检查器的正常/失败行为。
- 按文件名规则拦截运行目录、数据库及其 WAL/SHM/journal、ENV 路径、常见 SSH 私钥及 pem/key/p12/pfx 文件；目录和名称按大小写不敏感规则比较，不读取这些文件正文。`.env.example` 是无秘密模板例外，`.pub` 公钥文件不按私钥名拦截。这不是完整秘密扫描。
- 用 CommonMark 解析器检查已暂存 Markdown 的行内及引用式相对链接，包括嵌套列表和徽章外层链接。目标须在仓库内部且随 Git 交付，不能借未提交的 symlink 别名满足。忽略代码示例、HTML 链接、外链和锚点；不验证锚点存在性或外部网站可达性。
- 比较 v0.1 导出目录暂存集合、清单、SHA、大小与 PNG 头尺寸，额外未忽略的本地导出也会被拦截，被忽略的 Finder 元数据不参与。只读取暂存区 PNG/PDF 导出，不读取 `.pen` 内容。哈希一致不替代视觉审查，也不验证 PDF 页面渲染。
- 按 npm 锁文件安装依赖，运行类型、静态和格式检查、真实 SQLite 单元测试，构建主进程、预加载、协调进程、渲染资源和 Electron 原生绑定。
- 检查本次提交的空白错误。

macOS 还运行真实 Electron 原生烟测、公开 UI 和真实协调进程中断恢复。两个平台都在构建后重跑 Node 单元测试，macOS 先完成 Electron 原生烟测。CI 仅上传合成 UI 的 PNG、布局、运行结果及校验清单。工作流只有 `contents: read`，Action 固定完整提交 SHA，Python 工具发行文件固定哈希。检查无需账号秘密或模型额度。

## 随功能补充

后续接入层按实际支持能力增加消息回执、断线、重复派工和权限边界测试。界面扩展时补充公开 UI 验收与适当的性能基线。

真实供应商验收与普通 PR 测试分开，认证由本人在官方入口完成，用量按渠道记录。不能以协议 fixture、合成 UI 或作者自测冒作端到端适配通过。

## 资源与数据

运行数据库、日志、凭据和真实项目资料不提交 Git。Pen 源稿仅通过 Pen 工具读写，导出后独立复核 PNG/PDF。引入第三方代码或资源前记录固定来源、许可证、修改与适用归属，见[第三方说明](THIRD-PARTY-NOTICES.md)。

## 跨项目协调

同一项目内按已批准的职责分工推进。需要向其它项目会话申请共享应用的使用时间、预约或交接时，先向用户说明对象、原因和本次范围，取得明确同意后再发送。开发与自动合入授权不自动覆盖跨项目消息；一次允许不成为后续默认。未获同意时继续本项目独立工作。

Antigravity 等应用支持多个会话后台并行。需要避免竞争的是实际点击、输入、切换或审批时的共享界面焦点；不应把这个短暂控制扩成整个后台任务期间独占应用。会话各自执行时继续推进本项目独立工作；任何新的跨项目时间协调仍先征得用户同意。
