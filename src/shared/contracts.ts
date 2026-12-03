/**
 * Public foundation contracts shared by the renderer, main process and coordinator.
 * Connections and member sharing express local registration only. These types carry
 * no provider credentials and expose no process or filesystem operations.
 */
import type { CatalogAPI } from "./catalog.js";

export type Provider =
  "codex" | "deepseek-harness" | "claude-code" | "antigravity";
export type Role = "coordinator" | "implementer" | "reviewer" | "tester";
export type MemberRole = Exclude<Role, "coordinator">;

export interface Connection {
  id: string;
  name: string;
  provider: Provider;
  createdAt: string;
  status: "unverified";
  canStartSession: false;
  canSendMessage: false;
}

export interface Member {
  id: string;
  projectId: string;
  connectionId: string;
  name: string;
  role: Role;
  joinedAt: string;
  sharing: "project-name-and-role";
}

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  coordinatorMemberId: string;
  createdAt: string;
}

/** The main process adds current directory availability to these durable records. */
export interface StoredProjectSnapshot {
  project: Project;
  members: Member[];
}

export interface ProjectSnapshot extends StoredProjectSnapshot {
  directoryStatus: "available" | "unavailable";
}

export type EventType =
  "connection.registered" | "project.created" | "member.added";

export interface Event {
  seq: number;
  eventId: string;
  projectId: string | null;
  type: EventType;
  entityId: string;
  requestId: string;
  at: string;
}

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "CONFLICT"
  | "NOT_FOUND"
  | "PROJECT_EXISTS"
  | "DIRECTORY_UNAVAILABLE"
  | "DIRECTORY_EXPIRED"
  | "FORBIDDEN"
  | "SERVICE_UNAVAILABLE"
  | "STORAGE_ERROR";

export interface WorkbenchError {
  code: ErrorCode;
  message: string;
  field?: string;
  reason?: string;
}

export type Result<T> =
  { ok: true; value: T } | { ok: false; error: WorkbenchError };

export interface RegisterConnection {
  requestId: string;
  name: string;
  provider: Provider;
}

export interface CreateProjectMember {
  connectionId: string;
  name: string;
  role: Role;
}

export interface CreateProject {
  requestId: string;
  name: string;
  directoryToken: string;
  members: CreateProjectMember[];
}

export interface AddMember extends Omit<CreateProjectMember, "role"> {
  requestId: string;
  projectId: string;
  role: MemberRole;
}

export interface AddMemberOutcome {
  member: Member;
  disposition: "added" | "already_member";
}

export interface GetProject {
  projectId: string;
}

export interface ListEvents {
  projectId: string | null;
  afterSeq: number;
}

export interface DirectoryChoice {
  token: string;
  displayPath: string;
}

/** Recover a committed receipt after an unknown result. This option cannot write. */
export interface RecoveryOptions {
  recoveryOnly: true;
}

type OptionalRecovery = [] | [options: RecoveryOptions];

/** This surface is a typed caller aid. Receivers validate every runtime request. */
export interface WorkbenchAPI extends CatalogAPI {
  registerConnection(
    input: RegisterConnection,
    ...recovery: OptionalRecovery
  ): Promise<Result<Connection>>;
  listConnections(): Promise<Result<Connection[]>>;
  chooseDirectory(): Promise<Result<DirectoryChoice | null>>;
  createProject(
    input: CreateProject,
    ...recovery: OptionalRecovery
  ): Promise<Result<ProjectSnapshot>>;
  listProjects(): Promise<Result<Project[]>>;
  getProject(input: GetProject): Promise<Result<ProjectSnapshot>>;
  addMember(
    input: AddMember,
    ...recovery: OptionalRecovery
  ): Promise<Result<AddMemberOutcome>>;
  listEvents(input: ListEvents): Promise<Result<Event[]>>;
}
