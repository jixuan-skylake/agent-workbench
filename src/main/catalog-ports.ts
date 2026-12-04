/**
 * Mac catalog ports keep the registered directory and native confirmation in
 * main. A trusted source adapter may provide profile identity and page reads.
 * Opening a catalog performs no profile lookups or vendor reads.
 *
 * Codex wiring is optional and separate from the Claude adapter. Without a
 * Codex adapter the ports expose no cursor reader, so the core keeps Codex at
 * its fixed unavailable state. Codex consent goes only to a Codex-specific
 * window confirmation; if the window has none, the grant is cancelled rather
 * than shown under the Claude wording.
 */
import type {
  BoundScope,
  CatalogPorts,
  ClaudeBoundScope,
  CodexBoundScope,
  ProjectScope,
  SourcePreparation,
} from "../catalog/catalog.js";
import type {
  CatalogFailureReason,
  CatalogInvalidation,
  Source,
} from "../shared/catalog.js";
import type { Result } from "../shared/contracts.js";
import type { ClaudeCatalogClient } from "./claude-catalog-client.js";
import type { CoordinatorClient } from "./coordinator-client.js";
import { inspectDirectory, verifyDirectory } from "./directories.js";

export type CatalogSourceAdapter = Pick<
  CatalogPorts,
  "prepareSource" | "verifyScope" | "listPage"
>;

/** A trusted Codex reader: the main-process CodexCatalogClient. main wires
 * it only for a gated synthetic or G3 candidate construct (production keeps
 * it unwired). It receives only Codex scopes and never a renderer-chosen
 * profile, command or binary.
 * listCursorPage's signal is the core's per-snapshot read-session signal (see
 * CatalogPorts.listCursorPage): the same object for every page of one session,
 * aborted when that session ends even if no page is in flight. These ports
 * pass it through unchanged, so the adapter can bind one reader to it and stop
 * that reader on abort. */
export interface CodexCatalogSourceAdapter {
  prepareSource(
    project: ProjectScope,
    signal: AbortSignal,
  ): Promise<Result<SourcePreparation>>;
  verifyScope(scope: CodexBoundScope): ReturnType<CatalogPorts["verifyScope"]>;
  listCursorPage: NonNullable<CatalogPorts["listCursorPage"]>;
}

/** Bind per-document ports to the sole app-lifetime Claude client. The core
 * supplies its frozen grant and operation signal; a window cannot pick a
 * profile, alter this adapter or take ownership of another window's utility.
 */
export function createClaudeSourceAdapter(
  client: ClaudeCatalogClient,
): CatalogSourceAdapter {
  return {
    prepareSource: (project, source, signal) =>
      client.prepareSource(project, source, signal),
    verifyScope: (scope) => client.verifyScope(scope),
    listPage: (scope, offset, limit, signal) =>
      client.getClaudeRootPage(scope, offset, limit, signal),
  };
}

/** Bind the Codex adapter to the app-lifetime Codex client. The core passes
 * its frozen Codex scope and the read session's stable signal; a window can
 * neither choose a profile or component nor reach the client otherwise. */
export function createCodexSourceAdapter(
  client: CodexCatalogSourceAdapter,
): CodexCatalogSourceAdapter {
  return {
    prepareSource: (project, signal) => client.prepareSource(project, signal),
    verifyScope: (scope) => client.verifyScope(scope),
    listCursorPage: (scope, position, limit, signal) =>
      client.listCursorPage(scope, position, limit, signal),
  };
}

export interface CatalogWindow {
  isLive(): boolean;
  /** The existing Claude consent sheet. It never receives a Codex scope. */
  confirmRead(scope: ClaudeBoundScope): ReturnType<CatalogPorts["confirmRead"]>;
  /** Optional Codex consent. Absent means every Codex grant is cancelled. */
  confirmCodexRead?(
    scope: CodexBoundScope,
  ): ReturnType<CatalogPorts["confirmRead"]>;
  sendInvalidation(notice: CatalogInvalidation): void;
}

export const catalogServiceUnavailable = {
  ok: false,
  error: {
    code: "SERVICE_UNAVAILABLE",
    message: "本地项目服务不可用，请完整重启工作台。",
    reason: "service-unavailable",
  },
} as const;

const sourceUnavailable = {
  ok: false,
  error: {
    code: "SERVICE_UNAVAILABLE",
    message: "当前来源无法读取。",
    reason: "not-integrated",
  },
} as const;

export class MacCatalogPorts implements CatalogPorts {
  /** Present only when a Codex adapter is wired; its absence is the signal
   * the core uses to keep Codex ungrantable. */
  readonly listCursorPage?: NonNullable<CatalogPorts["listCursorPage"]>;

  constructor(
    private readonly coordinator: Pick<CoordinatorClient, "call">,
    private readonly owner: symbol,
    private readonly window: Pick<
      CatalogWindow,
      "confirmRead" | "confirmCodexRead" | "sendInvalidation"
    >,
    private readonly live: () => boolean,
    private readonly blocked: (source: Source) => CatalogFailureReason | null,
    private readonly sourceAdapter?: CatalogSourceAdapter,
    private readonly codexAdapter?: CodexCatalogSourceAdapter,
  ) {
    if (codexAdapter) {
      this.listCursorPage = async (scope, position, limit, signal) => {
        const blocked = this.blocked(scope.source);
        if (blocked)
          return {
            ok: false,
            error: {
              code: "SERVICE_UNAVAILABLE",
              message: "当前来源无法读取。",
              reason: blocked,
            },
          };
        if (signal.aborted || scope.source !== "codex")
          return sourceUnavailable;
        return codexAdapter.listCursorPage(scope, position, limit, signal);
      };
    }
  }

  async describeProject(projectId: string): Promise<Result<ProjectScope>> {
    const result = await this.coordinator.call("getProject", { projectId });
    if (!result.ok) return result;
    const { project } = result.value;
    if (!this.live() || project.id !== projectId)
      return catalogServiceUnavailable;
    const directory = await inspectDirectory(project.rootPath);
    if (!this.live()) return catalogServiceUnavailable;
    // Preserve directory failure independently of SQLite. A stored canonical
    // root which now resolves to another target cannot authorize that target.
    if (directory?.canonicalPath !== project.rootPath)
      return {
        ok: false,
        error: {
          code: "DIRECTORY_UNAVAILABLE",
          message: "项目文件夹不可用。",
        },
      };
    return { ok: true, value: { projectId, directoryIdentity: directory } };
  }

  async prepareSource(
    project: ProjectScope,
    source: Source,
    signal: AbortSignal,
  ): ReturnType<CatalogPorts["prepareSource"]> {
    const blocked = this.blocked(source);
    if (blocked)
      return {
        ok: false,
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "当前来源无法授权。",
          reason: blocked,
        },
      };
    const notIntegrated = {
      ok: true,
      value: { available: false, reason: "not-integrated" },
    } as const;
    if (signal.aborted) return notIntegrated;
    if (source === "codex")
      return this.codexAdapter
        ? this.codexAdapter.prepareSource(project, signal)
        : notIntegrated;
    if (!this.sourceAdapter) return notIntegrated;
    return this.sourceAdapter.prepareSource(project, source, signal);
  }

  async confirmRead(
    scope: BoundScope,
  ): ReturnType<CatalogPorts["confirmRead"]> {
    if (this.blocked(scope.source)) return "cancelled";
    if (scope.source === "codex")
      return this.window.confirmCodexRead?.(scope) ?? "cancelled";
    return this.window.confirmRead(scope);
  }

  async verifyScope(
    scope: BoundScope,
  ): ReturnType<CatalogPorts["verifyScope"]> {
    const blocked = this.blocked(scope.source);
    if (blocked) return blocked;
    if (!(await verifyDirectory(scope.directoryIdentity)))
      return "scope-unverified";
    const blockedAfterStat = this.blocked(scope.source);
    if (blockedAfterStat) return blockedAfterStat;
    const reason =
      scope.source === "codex"
        ? this.codexAdapter
          ? await this.codexAdapter.verifyScope(scope)
          : "not-integrated"
        : this.sourceAdapter
          ? await this.sourceAdapter.verifyScope(scope)
          : "not-integrated";
    return this.blocked(scope.source) ?? reason;
  }

  async listPage(
    scope: ClaudeBoundScope,
    offset: number,
    limit: number,
    signal: AbortSignal,
  ): ReturnType<CatalogPorts["listPage"]> {
    const blocked = this.blocked(scope.source);
    if (blocked)
      return {
        ok: false,
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "当前来源无法读取。",
          reason: blocked,
        },
      };
    if (!this.sourceAdapter || signal.aborted || scope.source !== "claude-code")
      return sourceUnavailable;
    return this.sourceAdapter.listPage(scope, offset, limit, signal);
  }

  invalidate(owner: symbol, notice: CatalogInvalidation): void {
    // The live check verifies the original frame, URL and registration in the
    // same turn as the main-frame send. A successor does not see this DTO.
    if (owner === this.owner && this.live())
      this.window.sendInvalidation(notice);
  }
}
