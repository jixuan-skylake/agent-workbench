/**
 * Synthetic stand-in for the pinned Codex CLI, run with process.execPath by
 * the client tests through an injected spawn. It never contacts a network,
 * never reads a real profile and only touches the synthetic CODEX_HOME given
 * by the client's whitelist environment.
 *
 * Shapes follow the pinned 0.171.0-alpha.13 generated schema (manifest
 * 446f2dab…): InitializeResponse {codexHome, platformFamily, platformOs,
 * userAgent}; ThreadListResponse {data, nextCursor}; JSON-RPC lines without
 * a "jsonrpc" field, as the G1 run observed. The startup-config line uses the
 * G1-observed shape {appServerVersion, configRequirements:{requirements}}.
 *
 * Behaviour comes from <CODEX_HOME>/fake-scenario.json (written by the test).
 * Every launch appends {argv, envKeys, cwd} and every inbound frame to
 * <CODEX_HOME>/fake-log.jsonl so tests can assert what the client sent.
 */
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const home = process.env.CODEX_HOME;
const scenario = JSON.parse(readFileSync(join(home, "fake-scenario.json"), "utf8"));
const argv = process.argv.slice(2);
const log = (entry) =>
  appendFileSync(join(home, "fake-log.jsonl"), `${JSON.stringify(entry)}\n`);
log({
  launch: argv.includes("--print-startup-config") ? "preflight" : "server",
  argv,
  envKeys: Object.keys(process.env).sort(),
  env: process.env,
  cwd: process.cwd(),
  cwdEntries: readdirSync(process.cwd()),
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const write = (text) => process.stdout.write(text);

if (argv.includes("--print-startup-config")) {
  const pre = scenario.preflight ?? {};
  if (pre.hang) setInterval(() => {}, 1000);
  else {
    write(
      pre.stdout ??
        `${JSON.stringify({ appServerVersion: "0.171.0-alpha.13", configRequirements: { requirements: null } })}\n`,
    );
    process.exitCode = pre.exit ?? 0;
  }
} else {
  serve(scenario.server ?? {});
}

function serve(server) {
  let lists = 0;
  let pending = "";
  if (server.onTerm === "ignore") process.on("SIGTERM", () => {});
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
    if (server.onEof === "ignore") setInterval(() => {}, 1000);
    else process.exit(0);
  });

  async function emit(text, fragment) {
    if (!fragment) return write(text);
    // Deliver byte by byte so multi-byte characters are split across chunks.
    for (const byte of Buffer.from(text, "utf8")) {
      process.stdout.write(Buffer.from([byte]));
      await sleep(1);
    }
  }

  async function handle(frame) {
    log({ frame });
    if (frame.method === "initialize") {
      const init = server.initialize ?? "ok";
      if (init === "silent") return;
      if (init === "exit") process.exit(3);
      if (init === "server-request")
        return write(`${JSON.stringify({ id: 77, method: "account/chatgptAuthTokens/refresh", params: {} })}\n`);
      if (init === "wrong-id") return write(`${JSON.stringify({ id: 5, result: {} })}\n`);
      if (init === "flood") {
        for (let i = 0; i < 40; i++)
          write(`${JSON.stringify({ method: "thread/started", params: { i } })}\n`);
      }
      if (init === "config-warning")
        return write(`${JSON.stringify({ method: "configWarning", params: { summary: server.secret } })}\n`);
      if (init === "oversize") return write("x".repeat(1024 * 1024 + 16));
      if (init === "bad-utf8") return write(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]));
      if (init === "stderr-flood") {
        // Flush more than 1 MiB of stderr, then answer late so the client has
        // certainly counted it before any response could arrive.
        await new Promise((resolve) =>
          process.stderr.write("e".repeat(1024 * 1024 + 1), resolve),
        );
        await sleep(200);
      }
      const result = {
        codexHome: init === "bad-home" ? `${home}/` : home,
        platformFamily: "unix",
        platformOs: "macos",
        userAgent: server.userAgent ?? "agent_workbench/0.171.0-alpha.13 (Mac OS 26.0.0; arm64) fake",
      };
      return emit(`${JSON.stringify({ id: frame.id, result })}\n`, init === "fragment");
    }
    if (frame.method === "initialized") return;
    if (frame.method === "thread/list") {
      lists++;
      const key = `${frame.params.archived ? "archived" : "active"}:${frame.params.cursor ?? ""}`;
      const spec = (server.pages ?? {})[key] ?? { result: { data: [], nextCursor: null } };
      if (spec.behavior === "silent") return;
      if (spec.behavior === "exit") process.exit(4);
      if (spec.behavior === "config-warning")
        return write(`${JSON.stringify({ method: "configWarning", params: { summary: server.secret } })}\n`);
      const body = spec.error
        ? { id: frame.id, error: { code: spec.error, message: server.secret ?? "x" } }
        : { id: frame.id, result: spec.result };
      await emit(`${JSON.stringify(body)}\n`, spec.behavior === "fragment");
      if (server.afterList?.at === lists) {
        await sleep(server.afterList.delay ?? 20);
        if (server.afterList.emit === "config-warning")
          write(`${JSON.stringify({ method: "configWarning", params: { summary: server.secret } })}\n`);
        if (server.afterList.emit === "exit") process.exit(5);
      }
    }
  }
}
