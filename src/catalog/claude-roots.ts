/** Fixed-release Claude root-list contract. The SDK is loaded only by the
 * utility entry. No conversation strings, paths or SDK objects leave this
 * projection, including when a malformed row is excluded.
 */
import { isAbsolute } from "node:path";
import { isCatalogUuid } from "../shared/catalog.js";
import type { ScopedPage } from "./catalog.js";

interface ClaudeRow {
  sessionId?: unknown;
  cwd?: unknown;
  lastModified?: unknown;
  archived?: unknown;
}
export type ClaudeList = (options: {
  dir: string;
  includeWorktrees: false;
  includeProgrammatic: true;
  offset: number;
  limit: number;
}) => Promise<readonly ClaudeRow[]>;

/** SDK 0.3.334 folds macOS paths to NFC before encoding one character per
 * UTF-16 code unit. Beyond 200 units it can enumerate matching bucket prefixes.
 * This gate does not change the spelling used for the later exact cwd match.
 */
export function allowedClaudeRoot(root: unknown): root is string {
  return (
    typeof root === "string" &&
    isAbsolute(root) &&
    !root.includes("\0") &&
    root.normalize("NFC").length <= 200
  );
}

export function allowedClaudePage(offset: unknown, limit: unknown): boolean {
  return (
    (limit === 25 || limit === 1) &&
    typeof offset === "number" &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    offset % limit === 0 &&
    offset / limit < 80
  );
}

/** A bad SDK response is distinguishable from a vendor call that threw. */
export class InvalidClaudePage extends Error {}

export async function readClaudeRoots(
  list: ClaudeList,
  root: string,
  offset: number,
  limit: number,
): Promise<ScopedPage> {
  if (!allowedClaudeRoot(root) || !allowedClaudePage(offset, limit))
    throw new InvalidClaudePage();
  const records = await list({
    dir: root,
    includeWorktrees: false,
    includeProgrammatic: true,
    limit,
    offset,
  });
  if (!Array.isArray(records) || records.length > limit)
    throw new InvalidClaudePage();
  const rows: ScopedPage["rows"] = [];
  for (const row of records as readonly ClaudeRow[]) {
    if (!row || typeof row !== "object" || row.cwd !== root) continue;
    const { sessionId } = row;
    if (!isCatalogUuid(sessionId)) continue;
    const { lastModified, archived } = row;
    const time =
      typeof lastModified === "number" && Number.isFinite(lastModified)
        ? new Date(lastModified)
        : null;
    rows.push({
      uuid: sessionId,
      updatedAt:
        time && Number.isFinite(time.getTime()) ? time.toISOString() : null,
      archived:
        archived === true ? "yes" : archived === false ? "no" : "unknown",
    });
  }
  return {
    rawCount: records.length,
    rows,
    excluded: records.length - rows.length,
  };
}
