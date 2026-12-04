/**
 * Frozen synthetic stand-in for the pinned Codex CLI, used only by the P3
 * synthetic construct (src/main/codex-catalog-mode.ts). Main reads this file
 * once, requires its exact SHA-256 (SYNTHETIC_HELPER_SHA256) and passes the
 * verified bytes to `process.execPath --input-type=module -e <source> -- …`,
 * so the code that runs is exactly these bytes and arguments arrive in
 * process.argv.slice(1). Any edit here must update the pinned hash.
 *
 * It never contacts a network and never reads a real profile. It only uses
 * the synthetic CODEX_HOME from the client's whitelisted environment.
 *
 * Frozen data: five thread/list pages over the active and archived lanes,
 * built from the request's exact cwd (X uses `${cwd}/sub` to be excluded).
 * Extra vendor fields (preview, name) carry sentinels the product must drop.
 * Behaviour options come only from <CODEX_HOME>/fake-scenario.json with the
 * exact keys onEof ("exit" | "ignore") and onTerm ("default" | "ignore");
 * a missing file means the defaults, any other problem exits with code 9.
 * Every launch and inbound frame (method plus list parameters) is appended
 * to <CODEX_HOME>/fake-log.jsonl for the acceptance to compare.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.CODEX_HOME;
const argv = process.argv.slice(1);
const version = "0.171.0-alpha.13";
const sentinel = "SENTINEL-P3";
const ids = {
  P: "0193aaaa-0000-7000-8000-000000000001",
  S: "0193aaaa-0000-7000-8000-000000000002",
  C: "0194cccc-0000-7000-8000-000000000003",
  F: "0195ffff-0000-7000-8000-000000000004",
  X: "0198eeee-0000-7000-8000-000000000005",
  M: "0196dddd-0000-7000-8000-000000000006",
  U: "0197bbbb-0000-7000-8000-000000000007",
  missingParent: "0199aaaa-0000-7000-8000-000000000008",
};

function options() {
  let text;
  try {
    text = readFileSync(join(home, "fake-scenario.json"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { onEof: "exit", onTerm: "default" };
    process.exit(9);
  }
  try {
    const parsed = JSON.parse(text);
    const keys = Object.keys(parsed);
    const onEof = parsed.onEof ?? "exit";
    const onTerm = parsed.onTerm ?? "default";
    if (
      keys.some((key) => key !== "onEof" && key !== "onTerm") ||
      !["exit", "ignore"].includes(onEof) ||
      !["default", "ignore"].includes(onTerm)
    )
      process.exit(9);
    return { onEof, onTerm };
  } catch {
    process.exit(9);
  }
}

const log = (entry) =>
  appendFileSync(join(home, "fake-log.jsonl"), `${JSON.stringify(entry)}\n`);
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const behaviour = options();
log({
  launch: argv.includes("--print-startup-config") ? "preflight" : "server",
  argv,
});

function thread(id, cwd, updatedAt, extra = {}) {
  return {
    id,
    cwd,
    ephemeral: false,
    updatedAt,
    createdAt: updatedAt,
    source: "cli",
    forkedFromId: null,
    parentThreadId: null,
    sessionId: id,
    preview: `${sentinel}-PREVIEW-${id}`,
    name: `${sentinel}-NAME-${id}`,
    status: { type: "notLoaded" },
    turns: [],
    ...extra,
  };
}

const spawnedBy = (parent) => ({
  source: { subAgent: { thread_spawn: { parent_thread_id: parent } } },
  parentThreadId: parent,
});

function page(lane, cursor, cwd) {
  switch (`${lane}:${cursor ?? ""}`) {
    case "active:":
      return {
        data: [thread(ids.C, cwd, 1_780_000_300, spawnedBy(ids.P))],
        nextCursor: "a1",
      };
    case "active:a1":
      return { data: [], nextCursor: "a2" };
    case "active:a2":
      return {
        data: [
          thread(ids.F, cwd, 1_780_000_400, { forkedFromId: ids.P }),
          thread(ids.S, cwd, 1_780_000_200),
          thread(ids.X, `${cwd}/sub`, 1_780_000_500),
        ],
        nextCursor: null,
      };
    case "archived:":
      return {
        data: [
          thread(ids.P, cwd, 1_780_000_100),
          thread(ids.S, cwd, 1_780_000_200),
        ],
        nextCursor: "z1",
      };
    case "archived:z1":
      return {
        data: [
          thread(ids.M, cwd, 1_780_000_600, spawnedBy(ids.missingParent)),
          thread(ids.U, cwd, 1_780_000_700, { forkedFromId: ids.U }),
        ],
        nextCursor: null,
      };
    default:
      return { data: [], nextCursor: null };
  }
}

if (argv.includes("--print-startup-config")) {
  write({ appServerVersion: version, configRequirements: { requirements: null } });
  process.exitCode = 0;
} else {
  if (behaviour.onTerm === "ignore") process.on("SIGTERM", () => {});
  let pending = "";
  process.stdin.on("data", (chunk) => {
    pending += chunk.toString("utf8");
    let index;
    while ((index = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      handle(JSON.parse(line));
    }
  });
  process.stdin.on("end", () => {
    log({ eof: true });
    if (behaviour.onEof === "ignore") setInterval(() => {}, 1000);
    else process.exit(0);
  });
}

function handle(frame) {
  if (frame.method === "initialize") {
    log({ frame: { method: frame.method } });
    return write({
      id: frame.id,
      result: {
        codexHome: home,
        platformFamily: "unix",
        platformOs: "macos",
        userAgent: `agent_workbench/${version} (Mac OS 26.0.0; arm64) fake`,
      },
    });
  }
  if (frame.method === "initialized") {
    log({ frame: { method: frame.method } });
    return;
  }
  if (frame.method === "thread/list") {
    const { archived, cursor, cwd, limit } = frame.params;
    log({ frame: { method: frame.method, params: { archived, cursor, cwd, limit } } });
    return write({ id: frame.id, result: page(archived ? "archived" : "active", cursor, cwd) });
  }
  log({ frame: { method: String(frame.method) } });
}
