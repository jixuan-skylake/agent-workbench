/**
 * Runtime validators for the local IPC and storage boundaries. A budgeted walk
 * first snapshots ordinary JSON data, so field validators only handle plain
 * values and never coerce input objects or invoke their accessors.
 */
import type {
  AddMember,
  CreateProject,
  CreateProjectMember,
  GetProject,
  ListEvents,
  Provider,
  RecoveryOptions,
  RegisterConnection,
  Result,
  Role,
} from "./contracts.js";

export const MAX_MEMBERS = 32;
const MAX_DISPLAY_NAME = 40;
const MAX_PROJECT_NAME = 80;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_DEPTH = 8;
const providers: readonly Provider[] = [
  "codex",
  "deepseek-harness",
  "claude-code",
  "antigravity",
];
const roles: readonly Role[] = [
  "coordinator",
  "implementer",
  "reviewer",
  "tester",
];
const unsafeKeys = new Set(["__proto__", "constructor", "prototype"]);
const uuidPattern =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
// A trailing line break must never disappear when a name is normalized.
const controlCharacters = /[\p{Cc}\u2028\u2029]/u;
const loneSurrogate = /\p{Cs}/u;
const utf8 = new TextEncoder();

type JsonValue = null | boolean | number | string | JsonValue[] | JsonRecord;
type JsonRecord = { [key: string]: JsonValue };

class InvalidInput extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

/** Count exactly the JSON UTF-8 representation, including escapes and punctuation. */
function snapshotJson(input: unknown): JsonValue {
  let remaining = MAX_JSON_BYTES;
  const ancestors = new Set<object>();

  function use(bytes: number): void {
    remaining -= bytes;
    if (remaining < 0) throw new InvalidInput("请求最多可包含 64 KiB 的数据。");
  }

  function visit(value: unknown, depth: number): JsonValue {
    if (depth > MAX_DEPTH) throw new InvalidInput("请求嵌套过深。");
    if (typeof value === "string") {
      // Code units are a lower bound on the byte cost. Limit before encoding a scalar.
      if (value.length + 2 > remaining) use(remaining + 1);
      use(utf8.encode(JSON.stringify(value)).length);
      return value;
    }
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "number"
    ) {
      if (typeof value === "number" && !Number.isFinite(value))
        throw new InvalidInput("请求包含无效数字。");
      use(JSON.stringify(value).length);
      return value;
    }
    if (typeof value !== "object" || ancestors.has(value)) {
      throw new InvalidInput("请求必须使用普通 JSON 数据。");
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (
      array
        ? prototype !== Array.prototype
        : prototype !== Object.prototype && prototype !== null
    ) {
      throw new InvalidInput("请求必须使用普通对象或数组。");
    }
    if (array && value.length > Math.floor((remaining + 1) / 2)) {
      throw new InvalidInput("请求最多可包含 64 KiB 的数据。");
    }
    const keys = Reflect.ownKeys(value);
    const count = array ? value.length : keys.length;
    if (array && keys.length !== count + 1) {
      throw new InvalidInput("数组必须包含连续且有效的元素。");
    }
    use(2 + Math.max(0, count - 1));
    ancestors.add(value);
    const output: JsonValue[] = [];
    const record: JsonRecord = {};
    for (let index = 0; index < count; index++) {
      const key = array ? String(index) : keys[index];
      if (typeof key !== "string" || unsafeKeys.has(key)) {
        throw new InvalidInput("请求包含无效字段。");
      }
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable || !Object.hasOwn(property, "value")) {
        throw new InvalidInput("请求包含无效字段。");
      }
      if (array) {
        output.push(visit(property.value, depth + 1));
      } else {
        use(1);
        visit(key, depth + 1);
        record[key] = visit(property.value, depth + 1);
      }
    }
    ancestors.delete(value);
    return array ? output : record;
  }

  return visit(input, 0);
}

function validate<T>(
  input: unknown,
  parse: (value: JsonValue) => T,
): Result<T> {
  try {
    return { ok: true, value: parse(snapshotJson(input)) };
  } catch (error) {
    if (error instanceof InvalidInput) {
      return {
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message: error.message,
          ...(error.field === undefined ? {} : { field: error.field }),
        },
      };
    }
    // IPC structured clone does not transfer proxies. Direct callers can still
    // supply unusual objects, so even a thrown property trap gets a safe result.
    return {
      ok: false,
      error: { code: "VALIDATION_ERROR", message: "请求格式无效。" },
    };
  }
}

function object(
  value: JsonValue,
  keys: readonly string[],
  field?: string,
): JsonRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidInput("请输入有效的表单内容。", field);
  }
  const extra = Object.keys(value).some((key) => !keys.includes(key));
  if (extra) throw new InvalidInput("表单包含未知字段。", field);
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) {
      throw new InvalidInput(
        "请填写此项。",
        field === undefined ? key : `${field}.${key}`,
      );
    }
  }
  return value;
}

function uuid(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length !== 36 ||
    !uuidPattern.test(value)
  ) {
    throw new InvalidInput("标识无效。", field);
  }
  return value.toLowerCase();
}

function name(value: JsonValue, field: string, limit: number): string {
  if (
    typeof value !== "string" ||
    controlCharacters.test(value) ||
    loneSurrogate.test(value)
  ) {
    throw new InvalidInput("名称不能包含换行、控制字符或无效字符。", field);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || [...trimmed].length > limit) {
    throw new InvalidInput(`名称须包含 1–${limit} 个字符。`, field);
  }
  return trimmed;
}

function choice<T extends string>(
  value: JsonValue,
  options: readonly T[],
  field: string,
): T {
  const match = options.find((option) => option === value);
  if (match === undefined) throw new InvalidInput("请选择有效选项。", field);
  return match;
}

const registerFields = ["requestId", "name", "provider"];
const createFields = ["requestId", "name", "directoryToken", "members"];
const addFields = ["requestId", "projectId", "connectionId", "name", "role"];

function parseRegister(fields: JsonRecord): RegisterConnection {
  return {
    requestId: uuid(fields.requestId, "requestId"),
    name: name(fields.name, "name", MAX_DISPLAY_NAME),
    provider: choice(fields.provider, providers, "provider"),
  };
}

function parseCreate(fields: JsonRecord): CreateProject {
  if (
    !Array.isArray(fields.members) ||
    fields.members.length < 1 ||
    fields.members.length > MAX_MEMBERS
  ) {
    throw new InvalidInput(`请选择 1–${MAX_MEMBERS} 位成员。`, "members");
  }
  const members = fields.members.map((value, index): CreateProjectMember => {
    const prefix = `members.${index}`;
    const member = object(value, ["connectionId", "name", "role"], prefix);
    return {
      connectionId: uuid(member.connectionId, `${prefix}.connectionId`),
      name: name(member.name, `${prefix}.name`, MAX_DISPLAY_NAME),
      role: choice(member.role, roles, `${prefix}.role`),
    };
  });
  if (members.filter((member) => member.role === "coordinator").length !== 1) {
    throw new InvalidInput("请指定一位主 Agent。", "members");
  }
  if (
    new Set(members.map((member) => member.connectionId)).size !==
    members.length
  ) {
    throw new InvalidInput("每个连接只能添加为一位项目成员。", "members");
  }
  return {
    requestId: uuid(fields.requestId, "requestId"),
    name: name(fields.name, "name", MAX_PROJECT_NAME),
    directoryToken: uuid(fields.directoryToken, "directoryToken"),
    members,
  };
}

function parseAdd(fields: JsonRecord): AddMember {
  return {
    requestId: uuid(fields.requestId, "requestId"),
    projectId: uuid(fields.projectId, "projectId"),
    connectionId: uuid(fields.connectionId, "connectionId"),
    name: name(fields.name, "name", MAX_DISPLAY_NAME),
    role: choice(
      fields.role,
      ["implementer", "reviewer", "tester"] as const,
      "role",
    ),
  };
}

export const validateRegisterConnection = (input: unknown) =>
  validate(input, (value) => parseRegister(object(value, registerFields)));
export const validateCreateProject = (input: unknown) =>
  validate(input, (value) => parseCreate(object(value, createFields)));
export const validateAddMember = (input: unknown) =>
  validate(input, (value) => parseAdd(object(value, addFields)));

/** The separate recovery option is strict and never enters the public digest. */
export function validateRecoveryOptions(
  input: unknown,
): Result<RecoveryOptions> {
  return validate(input, (value) => {
    const fields = object(value, ["recoveryOnly"]);
    if (fields.recoveryOnly !== true) {
      throw new InvalidInput("回执查询选项必须为 true。", "recoveryOnly");
    }
    return { recoveryOnly: true };
  });
}

export function validateGetProject(input: unknown): Result<GetProject> {
  return validate(input, (value) => ({
    projectId: uuid(object(value, ["projectId"]).projectId, "projectId"),
  }));
}

export function validateListEvents(input: unknown): Result<ListEvents> {
  return validate(input, (value) => {
    const fields = object(value, ["projectId", "afterSeq"]);
    const projectId =
      fields.projectId === null ? null : uuid(fields.projectId, "projectId");
    const { afterSeq } = fields;
    if (
      typeof afterSeq !== "number" ||
      !Number.isSafeInteger(afterSeq) ||
      afterSeq < 0
    ) {
      throw new InvalidInput("事件游标必须为非负安全整数。", "afterSeq");
    }
    return { projectId, afterSeq };
  });
}

export type PublicCommand =
  | ({ op: "registerConnection" } & RegisterConnection)
  | ({ op: "createProject" } & CreateProject)
  | ({ op: "addMember" } & AddMember);

/** Receipt lookup shares the write validators and checks the caller's request ID against the payload. */
export function validatePublicCommand(
  requestId: unknown,
  input: unknown,
): Result<PublicCommand> {
  return validate(input, (value) => {
    const op =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? value.op
        : undefined;
    let command: PublicCommand;
    switch (op) {
      case "registerConnection":
        command = {
          op,
          ...parseRegister(object(value, ["op", ...registerFields])),
        };
        break;
      case "createProject":
        command = {
          op,
          ...parseCreate(object(value, ["op", ...createFields])),
        };
        break;
      case "addMember":
        command = { op, ...parseAdd(object(value, ["op", ...addFields])) };
        break;
      default:
        throw new InvalidInput("命令类型无效。", "op");
    }
    if (uuid(requestId, "requestId") !== command.requestId) {
      throw new InvalidInput("命令标识与表单不一致。", "requestId");
    }
    return command;
  });
}
