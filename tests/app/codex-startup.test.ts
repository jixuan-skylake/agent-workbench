/**
 * Pure startup contract for the owned Codex helper (V1.1 B1/B2). Expected
 * argv/env come from the approved G1 launch spec (G1-APPROVED-LAUNCH-R1.json,
 * sha256 ba2a5174…) that the pinned 0.171.0-alpha.13 binary accepted; the
 * startup-config shape follows the G1 probe projection and V1.1 B2.2. TOML
 * escaping follows the TOML 1.0 basic-string rules. No process is started.
 */
import { describe, expect, it } from "vitest";
import {
  CODEX_DISABLE_OVERRIDES,
  MAX_STARTUP_CONFIG_BYTES,
  codexHelperEnv,
  codexPreflightArgv,
  codexServerArgv,
  hasForbiddenParentEnv,
  projectStartupConfig,
  tomlBasicString,
} from "../../src/catalog/codex-startup.js";

const version = "0.171.0-alpha.13";
const home = "/synthetic/home/.codex";
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);
const line = (value: unknown) => bytes(`${JSON.stringify(value)}\n`);
const secret = "SENTINEL-MANAGED-POLICY-TEXT";

describe("TOML basic strings", () => {
  it("escapes quotes, backslashes and every control character including DEL", () => {
    expect(tomlBasicString(home)).toBe(`"${home}"`);
    expect(tomlBasicString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(tomlBasicString("\b\t\n\f\r")).toBe('"\\b\\t\\n\\f\\r"');
    expect(tomlBasicString("\u0000\u0001\u001b\u001f\u007f")).toBe(
      '"\\u0000\\u0001\\u001B\\u001F\\u007F"',
    );
    // Other Unicode is valid unescaped in a TOML basic string.
    expect(tomlBasicString("/用户/é/😀")).toBe('"/用户/é/😀"');
  });

  it("refuses a string that cannot be encoded as valid UTF-8", () => {
    expect(() => tomlBasicString("/a\ud800b")).toThrow(RangeError);
    expect(() => tomlBasicString("/a\udc00")).toThrow(RangeError);
  });
});

describe("argv and environment", () => {
  const overrides = [
    "analytics.enabled=false",
    "otel.exporter=none",
    "otel.trace_exporter=none",
    "otel.metrics_exporter=none",
    "features.plugins=false",
    "features.hooks=false",
    "features.background_paginated_rollout_migration=false",
    "features.local_thread_store_compression=false",
  ];
  const flags = [
    ...overrides.flatMap((clause) => ["-c", clause]),
    "-c",
    `sqlite_home="${home}"`,
  ];

  it("builds the exact approved server and strict startup-config commands", () => {
    expect([...CODEX_DISABLE_OVERRIDES]).toEqual(overrides);
    expect(codexServerArgv(home)).toEqual([
      "app-server",
      "--listen",
      "stdio://",
      "--strict-config",
      ...flags,
    ]);
    expect(codexPreflightArgv(home)).toEqual([
      "app-server",
      "--print-startup-config",
      "--strict-config",
      ...flags,
    ]);
    const quoted = '/syn thetic/"q"/\\b/用户';
    expect(codexServerArgv(quoted).at(-1)).toBe(
      'sqlite_home="/syn thetic/\\"q\\"/\\\\b/用户"',
    );
    // A control character in the profile path fails closed here, as it does
    // for the environment and the initialize home check; the encoder itself
    // still escapes every control character (see above).
    expect(() => codexServerArgv("/syn\u007fthetic")).toThrow(RangeError);
    expect(() => codexPreflightArgv("/syn\tthetic")).toThrow(RangeError);
    expect(codexServerArgv(home)).not.toContain("--remote-control");
  });

  it("never loosens the sqlite_home directory", () => {
    for (const bad of ["", "relative", "/a/", "/a/../b", "//a", "/a/./b"]) {
      expect(() => codexServerArgv(bad), bad).toThrow(RangeError);
      expect(() => codexPreflightArgv(bad), bad).toThrow(RangeError);
    }
  });

  it("builds a closed whitelist environment with the remote-control guard", () => {
    const env = codexHelperEnv({
      home: "/synthetic/home",
      codexHome: home,
      tmpdir: "/synthetic/work/tmp-1",
    });
    expect(env).toEqual({
      HOME: "/synthetic/home",
      CODEX_HOME: home,
      TMPDIR: "/synthetic/work/tmp-1",
      PATH: "/usr/bin:/bin",
      LANG: "C",
      CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: "1",
    });
    expect(Object.getPrototypeOf(env)).toBe(null);
  });

  it("detects alternative-location variables by key only", () => {
    for (const key of [
      "CODEX_HOME",
      "CODEX_SQLITE_HOME",
      "CODEX_THREAD_STORE",
    ]) {
      const env = {};
      Object.defineProperty(env, key, {
        enumerable: true,
        get() {
          throw new Error(secret);
        },
      });
      expect(hasForbiddenParentEnv(env), key).toBe(true);
    }
    expect(hasForbiddenParentEnv({ CODEX_HOME: "" })).toBe(true);
    expect(hasForbiddenParentEnv({ HOME: "/x", CODEX_OTHER: "1" })).toBe(false);
  });
});

describe("startup-config projection", () => {
  const expected = { version, sqliteHome: home };
  const policy = {
    sqliteHome: null,
    featureRequirements: null,
    otel: null,
    allowRemoteControl: null,
    logDir: null,
  };
  const output = (requirements: unknown, extra: object = {}) =>
    line({
      appServerVersion: version,
      configRequirements: { requirements },
      ...extra,
    });

  it("accepts no managed requirements, as observed in the isolated G1 run", () => {
    expect(projectStartupConfig(output(null), expected)).toEqual({
      ok: true,
      requirements: null,
    });
  });

  it("projects only the bounded policy fields of managed requirements", () => {
    const result = projectStartupConfig(
      output({
        ...policy,
        sqliteHome: home,
        featureRequirements: {
          plugins: false,
          hooks: false,
          background_paginated_rollout_migration: false,
          local_thread_store_compression: false,
          unrelated_feature: true,
        },
        allowRemoteControl: false,
        logDir: "/managed/log/dir",
        model: secret,
        developerInstructions: secret,
      }),
      expected,
    );
    expect(result).toEqual({
      ok: true,
      requirements: { allowRemoteControl: false, logDirPresent: true },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain("/managed/log/dir");
  });

  it("rejects every unproven shape, error or forced protected feature", () => {
    const rejected: Array<[string, Uint8Array]> = [
      ["top-level error", output(null, { error: { message: secret } })],
      [
        "other version",
        line({
          appServerVersion: "0.171.0",
          configRequirements: { requirements: null },
        }),
      ],
      ["missing version", line({ configRequirements: { requirements: null } })],
      ["missing wrapper", line({ appServerVersion: version })],
      [
        "wrapper without requirements",
        line({ appServerVersion: version, configRequirements: {} }),
      ],
      ["requirements array", output([])],
      ["requirements string", output("x")],
      ...Object.keys(policy).map((key): [string, Uint8Array] => {
        const copy: Record<string, unknown> = { ...policy };
        delete copy[key];
        return [`missing ${key}`, output(copy)];
      }),
      [
        "other sqlite home",
        output({ ...policy, sqliteHome: "/elsewhere/.codex" }),
      ],
      ["sqlite home alias", output({ ...policy, sqliteHome: `${home}/` })],
      ...[
        "plugins",
        "hooks",
        "background_paginated_rollout_migration",
        "local_thread_store_compression",
      ].map((feature): [string, Uint8Array] => [
        `forced ${feature}`,
        output({ ...policy, featureRequirements: { [feature]: true } }),
      ]),
      [
        "non-boolean feature",
        output({ ...policy, featureRequirements: { plugins: "false" } }),
      ],
      ["feature array", output({ ...policy, featureRequirements: [] })],
      ["managed otel", output({ ...policy, otel: { exporter: "none" } })],
      [
        "remote policy string",
        output({ ...policy, allowRemoteControl: "true" }),
      ],
      ["empty log dir", output({ ...policy, logDir: "" })],
      ["numeric log dir", output({ ...policy, logDir: 1 })],
      ["not json", bytes("not json\n")],
      ["json array", bytes("[]\n")],
      [
        "two lines",
        bytes(
          `${JSON.stringify({ appServerVersion: version, configRequirements: { requirements: null } })}\n{}\n`,
        ),
      ],
      [
        "trailing bytes",
        bytes(
          `${JSON.stringify({ appServerVersion: version, configRequirements: { requirements: null } })}\nx`,
        ),
      ],
      [
        "no newline",
        bytes(
          JSON.stringify({
            appServerVersion: version,
            configRequirements: { requirements: null },
          }),
        ),
      ],
      ["empty", bytes("")],
      ["invalid utf-8", Uint8Array.from([0x7b, 0xff, 0x7d, 0x0a])],
    ];
    for (const [name, input] of rejected)
      expect(projectStartupConfig(input, expected), name).toEqual({
        ok: false,
      });
  });

  it("rejects output above the byte budget before decoding it", () => {
    const padded = bytes(
      `${JSON.stringify({
        appServerVersion: version,
        configRequirements: { requirements: null },
        pad: "x".repeat(MAX_STARTUP_CONFIG_BYTES),
      })}\n`,
    );
    expect(MAX_STARTUP_CONFIG_BYTES).toBe(256 * 1024);
    expect(projectStartupConfig(padded, expected)).toEqual({ ok: false });
  });
});
