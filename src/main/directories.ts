/**
 * Main-process directory authorization. The native chooser supplies an original
 * path, and the lease records exactly which live filesystem object it selected.
 * Failed registration can be retried until the first successful creation,
 * expiry, a replacement selection, or the end of the owning document.
 * Directory leases authorize registration only.
 */
import { randomUUID } from "node:crypto";
import { constants, realpath } from "node:fs";
import { access, stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { ResolvedDirectory } from "../coordinator/store.js";
import type { DirectoryChoice, Result } from "../shared/contracts.js";

const canonicalize = promisify(realpath.native);
const leaseDurationMs = 5 * 60 * 1000;

export interface DirectoryIdentity {
  selectedPath: string;
  canonicalPath: string;
  device: string;
  inode: string;
}

/**
 * Check directory metadata and effective read/search access without reading its
 * entries. Match the store's permission test so choosing, committing and
 * displaying a snapshot agree when a directory is no longer accessible.
 */
export async function inspectDirectory(
  selectedPath: string,
): Promise<DirectoryIdentity | null> {
  try {
    const canonicalPath = await canonicalize(selectedPath);
    const identity = await stat(canonicalPath, { bigint: true });
    if (!identity.isDirectory()) return null;
    await access(canonicalPath, constants.R_OK | constants.X_OK);
    return {
      selectedPath,
      canonicalPath,
      device: identity.dev.toString(10),
      inode: identity.ino.toString(10),
    };
  } catch {
    return null;
  }
}

export async function verifyDirectory(
  lease: DirectoryIdentity,
): Promise<ResolvedDirectory | null> {
  // Resolve from the original selection: the previous canonical target may
  // still exist even after the selected symbolic link points elsewhere.
  const current = await inspectDirectory(lease.selectedPath);
  return current !== null &&
    current.canonicalPath === lease.canonicalPath &&
    current.device === lease.device &&
    current.inode === lease.inode
    ? {
        path: current.canonicalPath,
        device: current.device,
        inode: current.inode,
      }
    : null;
}

interface WindowLeases {
  issued: Set<string>;
  active?: { token: string; expiresAt: number; identity: DirectoryIdentity };
}

export class DirectoryLeases {
  readonly #owners = new Map<symbol, WindowLeases>();

  constructor(private readonly clock: () => number = () => performance.now()) {}

  choose(owner: symbol, identity: DirectoryIdentity): DirectoryChoice {
    const state = this.#owners.get(owner) ?? { issued: new Set<string>() };
    const token = randomUUID();
    state.issued.add(token);
    state.active = {
      token,
      expiresAt: this.clock() + leaseDurationMs,
      identity,
    };
    this.#owners.set(owner, state);
    return { token, displayPath: identity.selectedPath };
  }

  resolve(owner: symbol, token: string): Result<DirectoryIdentity> {
    const state = this.#owners.get(owner);
    if (!state?.issued.has(token)) {
      return {
        ok: false,
        error: {
          code: "FORBIDDEN",
          message: "当前窗口未获得文件夹授权。",
          field: "directoryToken",
        },
      };
    }
    const active = state.active;
    if (active?.token === token && this.clock() < active.expiresAt) {
      return { ok: true, value: active.identity };
    }
    if (active?.token === token) delete state.active;
    return {
      ok: false,
      error: {
        code: "DIRECTORY_EXPIRED",
        message: "文件夹授权已失效，请重新选择。",
        field: "directoryToken",
      },
    };
  }

  consume(owner: symbol, token: string): void {
    const state = this.#owners.get(owner);
    if (state?.active?.token === token) delete state.active;
  }

  clearOwner(owner: symbol): void {
    // Older selections retain only an opaque token until the document ends so
    // this window receives EXPIRED while another window always receives FORBIDDEN.
    this.#owners.delete(owner);
  }
}
