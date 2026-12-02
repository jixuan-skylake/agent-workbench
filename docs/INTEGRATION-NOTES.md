# 接入调研索引

记录日期：2026-12-02。以下为官方文档入口与候选能力，并非本项目已验证的适配结果。实施时须再次核对当前版本、认证和实际计费。

| 接入方 | 官方入口 | 本次可确认的文档基础 |
| --- | --- | --- |
| Codex | https://learn.chatgpt.com/docs/app-server | App Server 协议、会话/回合、事件、审批、额度查询 |
| DeepSeek Harness | https://github.com/deepseek-ai/deepseek-harness/blob/master/python/sdk/README.md | 官方 Python SDK、独立运行时与 stdio JSON-RPC |
| Claude | https://code.claude.com/docs/en/agent-sdk/overview | Agent SDK、会话、消息、流式结果、权限和工具 |
| Antigravity | https://antigravity.google/docs/sdk/overview | 官方 SDK、状态化运行时、会话和工具执行 |

补充来源：

- Claude 订阅与 SDK 当前说明：https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
- Antigravity 登录说明：https://antigravity.google/docs/install

## 不应提前作出的假设

- 存在 SDK 不等于可无缝控制已有桌面会话。
- 桌面已登录不等于 SDK 自动使用同一账号、模型或计费池。
- 个人使用说明不等于允许第三方产品对公众提供同样的订阅认证入口。
- 提供模型 API 不等于保留桌面客户端的全部工具和 Agent 能力。
- 能查询 Token 不等于能读取余额、五小时/每周额度或账单费用。
- 发现某个进程不等于证明它属于当前项目或允许接管。

## 本机探测状态

本次只读探测发现 Homebrew 的 codex 命令入口存在，但 app-server --help 因其期望的原生可执行文件不存在而报 ENOENT。本次未修复、重装或改动任何现有 Agent 安装；该失败不能推断 Codex Desktop 不可用，后续适配需独立核实际二进制和版本。

Claude、DeepSeek、Antigravity 在本仓库尚未执行 SDK 推理、认证迁移或接管试验。其它项目曾完成的客户端验证不代替本项目的适配验收。
