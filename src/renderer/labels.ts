/** Human-facing vocabulary for the fixed bridge enums. These strings promise no provider capabilities. */
import type {
  Connection,
  Provider,
  Role,
  WorkbenchError,
} from "../shared/contracts.js";

export const providerLabels: Record<Provider, string> = {
  codex: "Codex",
  "deepseek-harness": "DeepSeek Harness",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
};

export const roleLabels: Record<Role, string> = {
  coordinator: "主 Agent",
  implementer: "开发",
  reviewer: "审查",
  tester: "测试",
};

/**
 * The catalog is the same in every view, so an ambiguous local connection
 * keeps the same identifier in the list, creation and member pickers. Start
 * with eight ID characters and extend only if another candidate shares them.
 * A project member can also have a separate display name, without losing the
 * identity of its registered connection.
 */
export function identityLabel(
  connection: Connection | undefined,
  catalog: readonly Connection[],
  memberName = connection?.name,
): string {
  if (!connection) return memberName ?? "未知连接";
  const provider = providerLabels[connection.provider];
  const base =
    connection.name === provider
      ? provider
      : `${connection.name} · ${provider}`;
  const peers = catalog.filter(
    (item) =>
      item.id !== connection.id &&
      item.name === connection.name &&
      item.provider === connection.provider,
  );
  let label = base;
  if (peers.length) {
    let length = 8;
    while (
      peers.some(
        (item) => item.id.slice(0, length) === connection.id.slice(0, length),
      )
    )
      length++;
    label = `${base} · 连接 ${connection.id.slice(0, length)}`;
  }
  return memberName === undefined || memberName === connection.name
    ? label
    : `${memberName}（${label}）`;
}

export const connectionStatus = "已登记 · 尚未连接";

export function fieldError(error: WorkbenchError | null, field: string) {
  return error?.field === field
    ? ({ "aria-invalid": true, "aria-describedby": "form-error" } as const)
    : {};
}
