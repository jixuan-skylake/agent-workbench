/** Single-page private Electron endpoint. A valid request may import and call
 * the external SDK exactly once. Its matching completion acknowledgement lets
 * the utility exit after the parent received the result; the parent separately
 * checks actual exit and discards every actively terminated candidate.
 */
import { locateClaudeSdk } from "./claude-installation.js";
import { isCatalogUuid, readCatalogFields } from "../shared/catalog.js";
import {
  allowedClaudePage,
  allowedClaudeRoot,
  InvalidClaudePage,
  readClaudeRoots,
} from "./claude-roots.js";

async function read(id: string, root: string, offset: number, limit: number) {
  let sdk: typeof import("@anthropic-ai/claude-agent-sdk");
  try {
    const entry = await locateClaudeSdk(__dirname);
    if (!entry) return { id, ok: false, reason: "sdk-unavailable" };
    sdk = await import(entry);
  } catch {
    return { id, ok: false, reason: "sdk-unavailable" };
  }
  if (typeof sdk.listSessions !== "function")
    return { id, ok: false, reason: "endpoint-unavailable" };
  try {
    const page = await readClaudeRoots(sdk.listSessions, root, offset, limit);
    return { id, ok: true, ...page };
  } catch (error) {
    // This local list API exposes no documented authentication, quota or
    // safety failures. Do not infer those from free-form provider text.
    return {
      id,
      ok: false,
      reason:
        error instanceof InvalidClaudePage
          ? "invalid-response"
          : "source-error",
    };
  }
}

/** Injecting this private receive/read/exit boundary lets tests exercise
 * invalid protocol phases without an Electron process or a real history read.
 */
export function serveClaudePage(
  port: {
    on(event: "message", callback: (event: { data: unknown }) => void): unknown;
    postMessage(value: unknown): void;
  },
  readPage: (
    id: string,
    root: string,
    offset: number,
    limit: number,
  ) => Promise<unknown>,
  exit: (code: number) => never,
): void {
  let started = false;
  let awaitingFinish: string | undefined;
  port.on("message", ({ data }: { data: unknown }) => {
    if (started) {
      const ack = readCatalogFields(data, ["id", "finish"]);
      const confirmed =
        awaitingFinish !== undefined &&
        ack?.id === awaitingFinish &&
        ack.finish === true;
      exit(confirmed ? 0 : 1);
    }
    const request = readCatalogFields(data, ["id", "root", "offset", "limit"]);
    if (
      !request ||
      !isCatalogUuid(request.id) ||
      !allowedClaudeRoot(request.root) ||
      typeof request.offset !== "number" ||
      typeof request.limit !== "number" ||
      !allowedClaudePage(request.offset, request.limit)
    )
      exit(1);
    // Latch before the first await: duplicate requests during import/read cannot
    // run another SDK call, even if their identifiers and options are identical.
    started = true;
    const { id, root, offset, limit } = request;
    void readPage(id, root, offset, limit)
      .then((result) => {
        awaitingFinish = id;
        port.postMessage(result);
      })
      .catch(() => exit(1));
  });
}
if (process.parentPort)
  serveClaudePage(process.parentPort, read, (code) => process.exit(code));
