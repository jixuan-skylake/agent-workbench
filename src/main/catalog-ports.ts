/**
 * Mac catalog ports keep the registered directory and native confirmation in
 * main. A trusted source adapter may provide profile identity and page reads.
 * Opening a catalog performs no profile lookups or vendor reads.
 */
import type {
  BoundScope,
  CatalogPorts,
  ProjectScope,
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

export interface CatalogWindow {
  isLive(): boolean;
  confirmRead(scope: BoundScope): ReturnType<CatalogPorts["confirmRead"]>;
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
  constructor(
    private readonly coordinator: Pick<CoordinatorClient, "call">,
    private readonly owner: symbol,
    private readonly window: Pick<
      CatalogWindow,
      "confirmRead" | "sendInvalidation"
    >,
    private readonly live: () => boolean,
    private readonly blocked: (source: Source) => CatalogFailureReason | null,
    private readonly sourceAdapter?: CatalogSourceAdapter,
  ) {}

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
    if (!this.sourceAdapter || signal.aborted)
      return {
        ok: true,
        value: { available: false, reason: "not-integrated" },
      };
    return this.sourceAdapter.prepareSource(project, source, signal);
  }

  async confirmRead(
    scope: BoundScope,
  ): ReturnType<CatalogPorts["confirmRead"]> {
    if (this.blocked(scope.source)) return "cancelled";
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
    if (!this.sourceAdapter) return "not-integrated";
    const reason = await this.sourceAdapter.verifyScope(scope);
    return this.blocked(scope.source) ?? reason;
  }

  async listPage(
    scope: BoundScope,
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
    if (!this.sourceAdapter || signal.aborted) return sourceUnavailable;
    return this.sourceAdapter.listPage(scope, offset, limit, signal);
  }

  invalidate(owner: symbol, notice: CatalogInvalidation): void {
    // The live check verifies the original frame, URL and registration in the
    // same turn as the main-frame send. A successor does not see this DTO.
    if (owner === this.owner && this.live())
      this.window.sendInvalidation(notice);
  }
}
