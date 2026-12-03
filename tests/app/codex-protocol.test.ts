/**
 * Attack-oriented checks for the pure Codex app-server protocol module. The
 * expected shapes come from the 0.171.0-alpha.13 generated schema
 * (ThreadListParams / ThreadListResponse / Initialize* / ServerNotification /
 * ServerRequest) and the agreed V1 decisions, not from the implementation.
 * No process, filesystem or network access happens here.
 */
import { describe, expect, it } from "vitest";
import {
  CODEX_OUTBOUND_METHODS,
  CODEX_OPT_OUT_NOTIFICATIONS,
  CODEX_SERVER_NOTIFICATIONS,
  CODEX_SOURCE_KINDS,
  MAX_CODEX_LINE_BYTES,
  buildInitializeFrame,
  buildInitializedFrame,
  buildThreadListFrame,
  classifyInboundLine,
  classifyInboundMessage,
  codexStopReason,
  projectThreadList,
  readInitializeResult,
} from "../../src/catalog/codex-protocol.js";

const cwd = "/synthetic/project";
const parent = "019a0000-0000-7000-8000-00000000000a";
const child = "019a0000-0000-7000-8000-00000000000b";
const other = "019a0000-0000-7000-8000-00000000000c";
const secret = "SENTINEL-PRIVATE-TEXT";

function parse(frame: string): Record<string, unknown> {
  expect(frame.endsWith("\n")).toBe(true);
  expect(frame.slice(0, -1)).not.toContain("\n");
  return JSON.parse(frame) as Record<string, unknown>;
}

function thread(overrides: Record<string, unknown> = {}) {
  return {
    id: child,
    cwd,
    ephemeral: false,
    updatedAt: 1_780_000_000,
    createdAt: 1_780_000_000,
    source: "cli",
    forkedFromId: null,
    parentThreadId: null,
    sessionId: child,
    preview: secret,
    name: secret,
    status: { type: "notLoaded" },
    turns: [],
    cliVersion: "0.171.0-alpha.13",
    modelProvider: "openai",
    projectId: null,
    ...overrides,
  };
}

function project(data: unknown[], nextCursor: unknown = null, limit = 25) {
  return projectThreadList({ data, nextCursor }, { cwd, limit });
}

describe("outbound frames", () => {
  it("permits exactly initialize, initialized and thread/list", () => {
    expect([...CODEX_OUTBOUND_METHODS]).toEqual([
      "initialize",
      "initialized",
      "thread/list",
    ]);
    const frames = [
      buildInitializeFrame("0.1.0"),
      buildInitializedFrame(),
      buildThreadListFrame({
        id: 1,
        cwd,
        position: { lane: "active", cursor: null },
        limit: 25,
      }),
    ];
    expect(frames.map((frame) => parse(frame).method)).toEqual([
      ...CODEX_OUTBOUND_METHODS,
    ]);
    for (const frame of frames)
      expect(parse(frame)).not.toHaveProperty("jsonrpc");
  });

  it("opts out of every server notification except configWarning", () => {
    expect(CODEX_SERVER_NOTIFICATIONS).toHaveLength(87);
    expect(new Set(CODEX_SERVER_NOTIFICATIONS).size).toBe(87);
    expect(CODEX_SERVER_NOTIFICATIONS).toContain("configWarning");
    expect(CODEX_SERVER_NOTIFICATIONS).toContain(
      "remoteControl/status/changed",
    );
    expect(CODEX_OPT_OUT_NOTIFICATIONS).toHaveLength(86);
    expect(CODEX_OPT_OUT_NOTIFICATIONS).not.toContain("configWarning");
    expect(
      CODEX_OPT_OUT_NOTIFICATIONS.every((name) =>
        CODEX_SERVER_NOTIFICATIONS.includes(name),
      ),
    ).toBe(true);
  });

  it("builds an initialize request without vendor-reserved or extra capabilities", () => {
    const frame = parse(buildInitializeFrame("0.1.0"));
    expect(frame).toEqual({
      id: 0,
      method: "initialize",
      params: {
        clientInfo: {
          name: "agent_workbench",
          title: "Agent Workbench",
          version: "0.1.0",
        },
        capabilities: {
          experimentalApi: false,
          explicitGatewayOauth: true,
          optOutNotificationMethods: [...CODEX_OPT_OUT_NOTIFICATIONS],
        },
      },
    });
    expect(() => buildInitializeFrame("")).toThrow(RangeError);
    expect(() => buildInitializeFrame("1.0\n")).toThrow(RangeError);
  });

  it("sends initialized as a bare client notification", () => {
    expect(buildInitializedFrame()).toBe('{"method":"initialized"}\n');
  });

  it("pins every thread/list filter and starts each lane without a cursor", () => {
    const active = parse(
      buildThreadListFrame({
        id: 1,
        cwd,
        position: { lane: "active", cursor: null },
        limit: 25,
      }),
    );
    expect(active).toEqual({
      id: 1,
      method: "thread/list",
      params: {
        cwd,
        useStateDbOnly: true,
        currentAccountOnly: true,
        modelProviders: [],
        sourceKinds: [
          "cli",
          "vscode",
          "exec",
          "appServer",
          "subAgent",
          "unknown",
        ],
        archived: false,
        limit: 25,
        sortKey: "created_at",
        sortDirection: "desc",
        cursor: null,
      },
    });
    expect([...CODEX_SOURCE_KINDS]).toEqual(
      (active.params as { sourceKinds: string[] }).sourceKinds,
    );
    const archived = parse(
      buildThreadListFrame({
        id: 7,
        cwd,
        position: { lane: "archived", cursor: "opaque-Cursor_01=" },
        limit: 1,
      }),
    );
    expect(archived.params).toMatchObject({
      archived: true,
      cursor: "opaque-Cursor_01=",
      limit: 1,
    });
  });

  it("never loosens the bound directory string", () => {
    const build = (value: string) =>
      buildThreadListFrame({
        id: 1,
        cwd: value,
        position: { lane: "active", cursor: null },
        limit: 25,
      });
    for (const bad of [
      "",
      "synthetic/project",
      "./project",
      "/synthetic/project/",
      "/synthetic/../synthetic/project",
      "/synthetic/./project",
      "//synthetic/project",
      "/synthetic//project",
      "/synthetic/pro\0ject",
      "/synthetic/pro\nject",
    ]) {
      expect(() => build(bad), JSON.stringify(bad)).toThrow(RangeError);
    }
    expect(parse(build("/")).params).toMatchObject({ cwd: "/" });
  });

  it("rejects request ids, limits and cursors outside the agreed bounds", () => {
    const build = (input: {
      id?: number;
      limit?: number;
      cursor?: string | null;
    }) =>
      buildThreadListFrame({
        id: input.id ?? 1,
        cwd,
        position: { lane: "active", cursor: input.cursor ?? null },
        limit: input.limit ?? 25,
      });
    for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(() => build({ id })).toThrow(RangeError);
    for (const limit of [0, 26, 2.5])
      expect(() => build({ limit })).toThrow(RangeError);
    for (const cursor of ["", "a".repeat(4097), "游标", "a b", "a\u007f"])
      expect(() => build({ cursor })).toThrow(RangeError);
    expect(() => build({ cursor: "a".repeat(4096) })).not.toThrow();
  });
});

describe("inbound classification", () => {
  it("accepts only the in-flight response and keeps only result or error code", () => {
    expect(classifyInboundLine('{"id":3,"result":{"data":[]}}', 3)).toEqual({
      type: "response",
      result: { data: [] },
    });
    expect(
      classifyInboundLine('{"jsonrpc":"2.0","id":3,"result":null}', 3),
    ).toEqual({ type: "response", result: null });
    const failed = classifyInboundLine(
      JSON.stringify({ id: 3, error: { code: -32001, message: secret } }),
      3,
    );
    expect(failed).toEqual({ type: "error", reason: "service-unavailable" });
    expect(
      classifyInboundLine(
        JSON.stringify({
          id: 3,
          error: { code: -32600, message: secret, data: secret },
        }),
        3,
      ),
    ).toEqual({ type: "error", reason: "source-error" });
    expect(JSON.stringify(failed)).not.toContain(secret);
  });

  it("treats mismatched, unsolicited or malformed responses as violations", () => {
    for (const [line, inFlight] of [
      ['{"id":4,"result":{}}', 3],
      ['{"id":"3","result":{}}', 3],
      ['{"id":3,"result":{}}', null],
      ['{"id":3,"result":{},"error":{"code":1,"message":""}}', 3],
      ['{"id":3}', 3],
      ['{"id":3,"result":{},"extra":1}', 3],
      ['{"jsonrpc":"1.0","id":3,"result":{}}', 3],
      ['{"id":3,"error":{"code":"x","message":""}}', 3],
      ['{"id":3,"error":{"code":1.5,"message":""}}', 3],
      ['{"id":3,"error":{"code":1}}', 3],
      ["[1]", 3],
      ["null", 3],
      ['"text"', 3],
      ["{not json", 3],
      ["", 3],
    ] as const) {
      expect(classifyInboundLine(line, inFlight), line).toEqual({
        type: "violation",
      });
    }
  });

  it("never answers a server request, including token refresh", () => {
    for (const method of [
      "account/chatgptAuthTokens/refresh",
      "item/commandExecution/requestApproval",
      "attestation/generate",
    ]) {
      expect(
        classifyInboundLine(JSON.stringify({ id: 3, method, params: {} }), 3),
      ).toEqual({ type: "violation" });
    }
  });

  it("stops on configWarning from the method alone and ignores other notifications", () => {
    const hostile = {
      method: "configWarning",
      get params(): never {
        throw new Error(secret);
      },
    };
    expect(classifyInboundMessage(hostile, 3)).toEqual({
      type: "notification",
      stop: "config-warning",
    });
    expect(
      classifyInboundLine(
        JSON.stringify({
          method: "configWarning",
          params: { summary: secret },
        }),
        null,
      ),
    ).toEqual({ type: "notification", stop: "config-warning" });
    expect(
      classifyInboundLine('{"method":"thread/started","params":{}}', 3),
    ).toEqual({ type: "notification", stop: null });
    expect(classifyInboundLine('{"method":5}', 3)).toEqual({
      type: "violation",
    });
  });

  it("reports a configuration fallback through an existing public reason", () => {
    expect(codexStopReason("config-warning")).toBe("source-error");
  });

  it("rejects an oversize line before parsing", () => {
    const line = `{"id":3,"result":"${"a".repeat(MAX_CODEX_LINE_BYTES)}"}`;
    expect(classifyInboundLine(line, 3)).toEqual({ type: "violation" });
    expect(MAX_CODEX_LINE_BYTES).toBe(1024 * 1024);
  });
});

describe("initialize response", () => {
  // InitializeResponse fields per the pinned 0.171.0-alpha.13 schema (manifest
  // 446f2dab…): codexHome, platformFamily, platformOs, userAgent. The G1 run
  // observed a user agent containing the exact version token.
  const version = "0.171.0-alpha.13";
  const expected = { codexHome: "/synthetic/home/.codex", version };
  const valid = {
    codexHome: "/synthetic/home/.codex",
    platformFamily: "unix",
    platformOs: "macos",
    userAgent: `agent_workbench/${version} (Mac OS 26.0.0; arm64) synthetic`,
  };

  it("accepts the exact home and version token without keeping the user agent", () => {
    expect(readInitializeResult(valid, expected)).toEqual({
      codexHome: valid.codexHome,
    });
    for (const userAgent of [
      version,
      `codex/${version}`,
      `x ${version} y`,
      `(${version})`,
    ])
      expect(
        readInitializeResult({ ...valid, userAgent }, expected),
        userAgent,
      ).toEqual({ codexHome: valid.codexHome });
  });

  it("rejects any other home, platform, version token or user agent shape", () => {
    for (const change of [
      { codexHome: "/synthetic/home/.codex/" },
      { codexHome: "/synthetic/home/../home/.codex" },
      { codexHome: "synthetic/home/.codex" },
      { platformOs: "linux" },
      { platformFamily: "windows" },
      { userAgent: "" },
      { userAgent: 5 },
      // The token must stand alone: no neighbouring word, dot or dash.
      { userAgent: "codex/0.171.0-alpha.130" },
      { userAgent: "codex/10.171.0-alpha.13" },
      { userAgent: "codex/0.171.0-alpha.13-dev" },
      { userAgent: "codex/0.171.0-alpha.13.1" },
      { userAgent: "codex/v0.171.0-alpha.13" },
      { userAgent: "codex/0.171.0-alpha.1" },
      { userAgent: "codex/0.172.0" },
      { userAgent: `codex/${version} ${"x".repeat(512)}` },
      { userAgent: `codex/${version}\n` },
    ]) {
      expect(
        readInitializeResult({ ...valid, ...change }, expected),
        JSON.stringify(change),
      ).toBe(undefined);
    }
    const missing: Partial<typeof valid> = { ...valid };
    delete missing.userAgent;
    expect(readInitializeResult(missing, expected)).toBe(undefined);
    expect(readInitializeResult(null, expected)).toBe(undefined);
    expect(
      readInitializeResult(valid, { ...expected, version: "0.171.0" }),
    ).toBe(undefined);
  });
});

describe("thread/list projection", () => {
  it("classifies only from native source, fork and parent fields", () => {
    const cases: Array<[Record<string, unknown>, unknown]> = [
      [{}, { kind: "session", relation: "none", parentUuid: null }],
      [
        { source: "vscode", forkedFromId: parent },
        { kind: "fork", relation: "forked-from", parentUuid: parent },
      ],
      [
        {
          source: {
            subAgent: { thread_spawn: { parent_thread_id: parent, depth: 1 } },
          },
        },
        { kind: "child", relation: "parent", parentUuid: parent },
      ],
      [
        {
          source: {
            subAgent: { thread_spawn: { parent_thread_id: parent, depth: 1 } },
          },
          parentThreadId: parent.toUpperCase(),
        },
        { kind: "child", relation: "parent", parentUuid: parent },
      ],
      [
        { source: { subAgent: "review" } },
        { kind: "child", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { source: { subAgent: "memory_consolidation" } },
        { kind: "child", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { source: { subAgent: { other: "x" } } },
        { kind: "child", relation: "parent-unknown", parentUuid: null },
      ],
      // Contradictions, self references and unrecognized shapes prove nothing.
      [
        {
          source: {
            subAgent: { thread_spawn: { parent_thread_id: parent, depth: 1 } },
          },
          parentThreadId: other,
        },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        {
          source: {
            subAgent: { thread_spawn: { parent_thread_id: child, depth: 1 } },
          },
        },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        {
          source: {
            subAgent: { thread_spawn: { parent_thread_id: "nope", depth: 1 } },
          },
        },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { forkedFromId: child },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { forkedFromId: "not-a-uuid" },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { parentThreadId: parent },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { source: "unknown" },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { source: { custom: "x" } },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { source: { subAgent: "later" } },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { source: { subAgent: {} } },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
      [
        { source: 7 },
        { kind: "unknown", relation: "parent-unknown", parentUuid: null },
      ],
    ];
    for (const [change, expected] of cases) {
      const page = project([thread(change)]);
      expect(page?.rows, JSON.stringify(change)).toEqual([
        {
          uuid: child,
          updatedAt: "2026-05-28T20:26:40.000Z",
          ...(expected as object),
        },
      ]);
    }
  });

  it("rejects malformed or self fork evidence on every source branch (R1-3)", () => {
    const spawn = {
      source: {
        subAgent: { thread_spawn: { parent_thread_id: parent, depth: 1 } },
      },
    };
    const unknown = {
      kind: "unknown",
      relation: "parent-unknown",
      parentUuid: null,
    };
    const cases: Array<[string, Record<string, unknown>, unknown]> = [
      // A valid independent fork may coexist with spawn evidence; the direct
      // spawn parent is shown (confirmed in review).
      [
        "valid fork with spawn",
        { ...spawn, forkedFromId: other },
        { kind: "child", relation: "parent", parentUuid: parent },
      ],
      [
        "malformed fork with spawn",
        { ...spawn, forkedFromId: "not-a-uuid" },
        unknown,
      ],
      ["empty-string fork with spawn", { ...spawn, forkedFromId: "" }, unknown],
      ["self fork with spawn", { ...spawn, forkedFromId: child }, unknown],
      [
        "self fork alias with spawn",
        { ...spawn, forkedFromId: child.toUpperCase() },
        unknown,
      ],
      [
        "self fork alias on a root source",
        { source: "exec", forkedFromId: child.toUpperCase() },
        unknown,
      ],
      [
        "malformed fork on a parentless sub-agent",
        { source: { subAgent: "review" }, forkedFromId: 5 },
        unknown,
      ],
      [
        "self fork on another sub-agent",
        { source: { subAgent: { other: "x" } }, forkedFromId: child },
        unknown,
      ],
      [
        "self parentThreadId alias on a parentless sub-agent",
        {
          source: { subAgent: "compact" },
          parentThreadId: child.toUpperCase(),
        },
        unknown,
      ],
      [
        "self spawn parent alias",
        {
          source: {
            subAgent: {
              thread_spawn: { parent_thread_id: child.toUpperCase(), depth: 1 },
            },
          },
        },
        unknown,
      ],
      [
        "top-level parent contradicts spawn parent",
        { ...spawn, parentThreadId: other.toUpperCase() },
        unknown,
      ],
    ];
    for (const [name, change, expected] of cases) {
      expect(project([thread(change)])?.rows, name).toEqual([
        {
          uuid: child,
          updatedAt: "2026-05-28T20:26:40.000Z",
          ...(expected as object),
        },
      ]);
    }
    // Real schema rows may omit the optional fork/parent fields entirely.
    const bare: Record<string, unknown> = thread(spawn);
    delete bare.forkedFromId;
    delete bare.parentThreadId;
    expect(project([bare])?.rows[0]).toMatchObject({
      kind: "child",
      relation: "parent",
      parentUuid: parent,
    });
  });

  it("excludes rows outside the exact bound directory or with invalid fields", () => {
    const excluded = [
      { id: "not-a-uuid" },
      { cwd: "/synthetic/project/" },
      { cwd: "/synthetic/project/sub" },
      { cwd: "/synthetic/proj" },
      { cwd: "/synthetic/project-worktree" },
      { cwd: "/synthetic/../synthetic/project" },
      { cwd: "synthetic/project" },
      { cwd: undefined },
      { ephemeral: true },
      { ephemeral: undefined },
      { updatedAt: -1 },
      { updatedAt: 1.5 },
      { updatedAt: 253_402_300_800 },
      { updatedAt: "1780000000" },
    ];
    const page = project(
      [thread({ id: parent }), ...excluded.map((change) => thread(change))],
      null,
      25,
    );
    expect(page).toMatchObject({
      rawCount: excluded.length + 1,
      excluded: excluded.length,
      nextCursor: null,
    });
    expect(page?.rows.map((row) => row.uuid)).toEqual([parent]);
  });

  it("does not read titles, previews, paths, turns, session ids or status", () => {
    const row = thread();
    for (const field of [
      "preview",
      "name",
      "path",
      "turns",
      "sessionId",
      "status",
      "gitInfo",
      "agentNickname",
      "agentRole",
      "createdAt",
    ]) {
      Object.defineProperty(row, field, {
        enumerable: true,
        get() {
          throw new Error(`${secret}:${field}`);
        },
      });
    }
    const page = project([row]);
    expect(page?.rows).toHaveLength(1);
    expect(Object.keys(page!.rows[0]!).sort()).toEqual([
      "kind",
      "parentUuid",
      "relation",
      "updatedAt",
      "uuid",
    ]);
    expect(JSON.stringify(page)).not.toContain(secret);
  });

  it("returns the vendor cursor verbatim and rejects malformed pages", () => {
    expect(project([], "next-page_1")).toEqual({
      rawCount: 0,
      rows: [],
      excluded: 0,
      nextCursor: "next-page_1",
    });
    // The pinned Rust response always serializes next_cursor; only an explicit
    // null ends a lane. A missing field is malformed, not an end signal (R1-4).
    expect(project([], null)?.nextCursor).toBe(null);
    expect(projectThreadList({ data: [] }, { cwd, limit: 25 })).toBe(undefined);
    expect(projectThreadList({ data: [thread()] }, { cwd, limit: 25 })).toBe(
      undefined,
    );
    for (const cursor of ["", "a".repeat(4097), "游标", 5, {}])
      expect(project([], cursor), JSON.stringify(cursor)).toBe(undefined);
    expect(project([thread(), thread({ id: parent })], null, 1)).toBe(
      undefined,
    );
    expect(projectThreadList({ data: {} }, { cwd, limit: 25 })).toBe(undefined);
    expect(projectThreadList(null, { cwd, limit: 25 })).toBe(undefined);
    expect(projectThreadList([], { cwd, limit: 25 })).toBe(undefined);
    expect(project([null])).toBe(undefined);
    expect(project([[thread()]])).toBe(undefined);
  });
});
