/**
 * Track one uncertain command across reloads. The versioned journal stores
 * only the bounded public payload; entities and all receipts come from SQLite.
 * Recovery never submits a normal write, even when a lookup finds no receipt.
 */
import { useRef, useState } from "react";
import type {
  AddMember,
  AddMemberOutcome,
  Connection,
  CreateProject,
  ProjectSnapshot,
  RegisterConnection,
  Result,
  WorkbenchError,
} from "../shared/contracts.js";
import { validatePublicCommand } from "../shared/validation.js";

export const journalKey = "agent-workbench.pending-command";
const journalLimit = 64 * 1024;

type CommandPayloads = {
  registerConnection: RegisterConnection;
  createProject: CreateProject;
  addMember: AddMember;
};

type CommandResults = {
  registerConnection: Connection;
  createProject: ProjectSnapshot;
  addMember: AddMemberOutcome;
};

export type Command = {
  [Op in keyof CommandPayloads]: { op: Op; payload: CommandPayloads[Op] };
}[keyof CommandPayloads];

export type Receipt = {
  [Op in keyof CommandResults]: { op: Op; value: CommandResults[Op] };
}[keyof CommandResults];

type Journal =
  | { state: "empty" }
  | { state: "invalid"; message: string }
  | {
      state: "pending";
      command: Command;
      status: "unchecked" | "missing" | "unavailable";
      message?: string;
    };

const empty = { state: "empty" } as const;
const unreadable = {
  state: "invalid",
  message: "无法读取待确认记录。清除这条记录后才能提交新操作。",
} as const;

function readJournal(): Journal {
  try {
    const stored = localStorage.getItem(journalKey);
    if (stored === null) return empty;
    if (
      stored.length > journalLimit ||
      new TextEncoder().encode(stored).length > journalLimit
    )
      return unreadable;
    const record: unknown = JSON.parse(stored);
    if (
      !record ||
      typeof record !== "object" ||
      !("version" in record) ||
      record.version !== 1 ||
      !("command" in record) ||
      !record.command ||
      typeof record.command !== "object" ||
      Object.keys(record).length !== 2 ||
      !("op" in record.command) ||
      !("payload" in record.command) ||
      Object.keys(record.command).length !== 2 ||
      !record.command.payload ||
      typeof record.command.payload !== "object" ||
      Array.isArray(record.command.payload) ||
      Object.hasOwn(record.command.payload, "op") ||
      !("requestId" in record.command.payload)
    )
      return unreadable;

    const { op, payload } = record.command;
    const validated = validatePublicCommand(payload.requestId, {
      ...payload,
      op,
    });
    if (!validated.ok) return unreadable;
    // Retain the submitted public input, including its original whitespace.
    // Validation above proves this original payload has exactly the expected fields.
    return {
      state: "pending",
      command: record.command as Command,
      status: "unchecked",
    };
  } catch {
    return unreadable;
  }
}

function receipt<Op extends keyof CommandResults>(
  op: Op,
  result: Result<CommandResults[Op]>,
): Result<{ op: Op; value: CommandResults[Op] }> {
  return result.ok ? { ok: true, value: { op, value: result.value } } : result;
}

function unavailable(message: string): Result<never> {
  return { ok: false, error: { code: "SERVICE_UNAVAILABLE", message } };
}

async function send(
  command: Command,
  recovery: boolean,
): Promise<Result<Receipt>> {
  const api = window.workbench;
  const options: [] | [{ recoveryOnly: true }] = recovery
    ? [{ recoveryOnly: true }]
    : [];
  try {
    switch (command.op) {
      case "registerConnection":
        return receipt(
          command.op,
          await api.registerConnection(command.payload, ...options),
        );
      case "createProject":
        return receipt(
          command.op,
          await api.createProject(command.payload, ...options),
        );
      case "addMember":
        return receipt(
          command.op,
          await api.addMember(command.payload, ...options),
        );
    }
  } catch {
    return unavailable("无法确认本地操作的结果。请查询同一请求的回执。");
  }
}

/** State lives above all forms so navigation and sheet dismissal cannot bypass it. */
export function useCommands() {
  const journal = useRef<Journal | undefined>(undefined);
  if (journal.current === undefined) journal.current = readJournal();
  const [view, setView] = useState(journal.current);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);

  function update(next: Journal) {
    journal.current = next;
    setView(next);
  }

  function clear(): boolean {
    try {
      localStorage.removeItem(journalKey);
    } catch {
      update({
        state: "invalid",
        message: "无法清除待确认记录。当前无法提交新操作。",
      });
      return false;
    }
    update(empty);
    return true;
  }

  async function run(
    command: Command,
    recovery: boolean,
  ): Promise<Result<Receipt>> {
    busy.current = true;
    setPending(true);
    try {
      const result = await send(command, recovery);
      if (result.ok) {
        clear();
      } else if (
        recovery &&
        (result.error.code === "CONFLICT" ||
          result.error.code === "VALIDATION_ERROR")
      ) {
        // A valid-looking journal can still disagree with its stored digest.
        // Keep it as evidence and require explicit clearing, never a new write.
        update({ state: "invalid", message: result.error.message });
      } else if (recovery) {
        const status =
          result.error.reason === "receipt-not-found"
            ? "missing"
            : "unavailable";
        update({
          state: "pending",
          command,
          status,
          message:
            status === "missing"
              ? "未找到已提交记录，本次未重做操作"
              : result.error.message,
        });
      } else if (result.error.code === "SERVICE_UNAVAILABLE") {
        // A lost IPC response is indistinguishable from a lost acknowledgement
        // after commit. Keep the original request and require receipt lookup.
        update({
          state: "pending",
          command,
          status: "unavailable",
          message: result.error.message,
        });
      } else {
        clear();
      }
      return result;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function submit(command: Command): Promise<Result<Receipt>> {
    if (busy.current || journal.current?.state !== "empty")
      return unavailable("请先处理上一次操作的回执。");
    const validated = validatePublicCommand(command.payload.requestId, {
      op: command.op,
      ...command.payload,
    });
    if (!validated.ok) return validated;
    try {
      const stored = JSON.stringify({ version: 1, command });
      if (new TextEncoder().encode(stored).length > journalLimit)
        return unavailable("本次操作内容过长，无法保存待确认记录。");
      localStorage.setItem(journalKey, stored);
    } catch {
      return unavailable("无法保存待确认记录，本次未提交。");
    }
    update({ state: "pending", command, status: "unchecked" });
    return run(command, false);
  }

  async function recover(): Promise<Result<Receipt> | null> {
    if (busy.current || journal.current?.state !== "pending") return null;
    return run(journal.current.command, true);
  }

  return {
    view,
    pending,
    submit,
    recover,
    discard: () => !busy.current && clear(),
  };
}

/** Reuse a request ID until the form is actually edited, even for known retryable errors. */
export function useFormCommand(
  submit: (command: Command) => Promise<Result<Receipt>>,
) {
  const requestId = useRef<string | undefined>(undefined);
  const [error, setError] = useState<WorkbenchError | null>(null);

  return {
    error,
    edit() {
      requestId.current = undefined;
      setError(null);
    },
    report(error: WorkbenchError) {
      setError(error);
    },
    async send(make: (id: string) => Command) {
      requestId.current ??= crypto.randomUUID();
      const result = await submit(make(requestId.current));
      setError(result.ok ? null : result.error);
    },
  };
}
