# 开发协作

本项目当前已有需求、研究和 Pen 静态设计，应用技术栈与完整实现方案尚未确定。基础 CI 的 Python 工具不代表应用必须采用 Python。

## 分支与 PR

1. 在 Issue 或任务说明中确定目标、文件范围、接口和验收条件；同一范围只安排一位作者。
2. 从最新 main 创建工作分支。Codex 使用 `codex/` 前缀，朋友可使用自己的用户名或 `feature/` 前缀。
3. 编写实现与必要源码注释，同时补充能检出具体错误的测试。作者自测、独立审查、独立验证分别记录。
4. PR 标题与正文默认中文，说明最终行为、改动范围、验证结果与限制。
5. CI 和审查通过后，等待项目所有者明确同意该 PR 或指定批次，再合入 main。通过检查本身不等于获得合入授权。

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

使用 `.node-version` 固定的 Node，在全新检出中按与 CI 相同的命令安装和验证：

```bash
npm ci --ignore-scripts --registry=https://registry.npmjs.org
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run build
npm run test:electron
npm audit --registry=https://registry.npmjs.org
```

Node 测试使用锁定的 better-sqlite3 包内预构建模块，跳过依赖安装脚本可避免其隐式 node-gyp 请求额外的 Node 头文件。桌面构建使用已校验的 Electron 头文件在隔离目录编译另一个绑定。Electron 烟测首次启动由固定的 Electron npm 包下载本机应用二进制并核对发行包校验和，使用独立测试数据目录。[npm 安装选项](https://docs.npmjs.com/cli/v11/commands/npm-ci/#ignore-scripts)

## 当前 CI 做什么

工作流：[repository-quality.yml](.github/workflows/repository-quality.yml)。PR、main 更新和手动运行时，在 Ubuntu 24.04 与 macOS 15 执行相同门槛：

- Ruff 格式检查与静态检查，覆盖检查脚本和测试。
- 使用真实临时 Git 仓库验证检查器的正常/失败行为。
- 按文件名规则拦截运行目录、数据库及其 WAL/SHM/journal、ENV 路径、常见 SSH 私钥及 pem/key/p12/pfx 文件；目录和名称按大小写不敏感规则比较，不读取这些文件正文。`.env.example` 是无秘密模板例外，`.pub` 公钥文件不按私钥名拦截。这不是完整秘密扫描。
- 用 CommonMark 解析器检查已暂存 Markdown 的行内及引用式相对链接，包括嵌套列表和徽章外层链接。目标须在仓库内部且随 Git 交付，不能借未提交的 symlink 别名满足。忽略代码示例、HTML 链接、外链和锚点；不验证锚点存在性或外部网站可达性。
- 比较 v0.1 导出目录暂存集合、清单、SHA、大小与 PNG 头尺寸，额外未忽略的本地导出也会被拦截，被忽略的 Finder 元数据不参与。只读取暂存区 PNG/PDF 导出，不读取 `.pen` 内容。哈希一致不替代视觉审查，也不验证 PDF 页面渲染。
- 检查本次提交的空白错误。

工作流只有 `contents: read`，Action 固定完整提交 SHA，工具发行文件固定哈希；不使用账号秘密，不自动调用任何模型或花费模型余额。测试中只使用自建合成样本。

## 随功能补充

第一份应用代码的 PR 就须增加相应格式/静态检查、类型检查、单元测试和构建；不能留一个永远成功的占位检查。持久层加入真实数据库与崩溃恢复测试，接入层加入消息回执、断线、重复派工和权限边界测试，界面加入公开 UI 流程及性能基线。

真实供应商验收与普通 PR 测试分开，认证由本人在官方入口完成，用量按渠道记录。不能以协议 fixture、合成 UI 或作者自测冒作端到端适配通过。

## 资源与数据

运行数据库、日志、凭据和真实项目资料不提交 Git。Pen 源稿仅通过 Pen 工具读写，导出后独立复核 PNG/PDF。引入第三方代码或资源前记录固定来源、许可证、修改与适用归属，见[第三方说明](THIRD-PARTY-NOTICES.md)。
