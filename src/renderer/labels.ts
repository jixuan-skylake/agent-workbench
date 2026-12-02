/** Human-facing vocabulary for the fixed bridge enums. These strings promise no provider capabilities. */
import type { Provider, Role, WorkbenchError } from "../shared/contracts.js";

export const providerLabels: Record<Provider, string> = {
  codex: "Codex",
  "deepseek-harness": "DeepSeek Harness",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
};

export const roleLabels: Record<Role, string> = {
  coordinator: "主协调者",
  implementer: "程序实现",
  reviewer: "独立审查",
  tester: "独立测试",
};

export const connectionStatus = "已登记 · 尚未连接";

export function fieldError(error: WorkbenchError | null, field: string) {
  return error?.field === field
    ? ({ "aria-invalid": true, "aria-describedby": "form-error" } as const)
    : {};
}
