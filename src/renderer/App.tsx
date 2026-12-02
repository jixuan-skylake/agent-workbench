/**
 * Coordinates real ledger reads, navigation and command receipts. The bridge
 * remains the authority for connections and member identity; selecting a
 * member merely opens read-only details within the current project.
 */
import { useEffect, useRef, useState } from "react";
import type {
  AddMemberOutcome,
  Connection,
  Project,
  ProjectSnapshot,
  Result,
} from "../shared/contracts.js";
import { useCommands, type Command, type Receipt } from "./commands.js";
import { ConnectionForm } from "./components/ConnectionForm.js";
import { MemberSheet } from "./components/MemberSheet.js";
import { SessionCatalog } from "./components/SessionCatalog.js";
import { ProjectForm } from "./components/ProjectForm.js";
import { connectionStatus, identityLabel, roleLabels } from "./labels.js";

type Screen = "projects" | "connections" | "create" | "project";

interface LedgerLists {
  projects: Project[];
  connections: Connection[];
}

export function App() {
  const [screen, setScreen] = useState<Screen>("projects");
  const [lists, setLists] = useState<LedgerLists | null>(null);
  const [startupError, setStartupError] = useState("");
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [projectError, setProjectError] = useState("");
  const [registering, setRegistering] = useState(false);
  const [startingProject, setStartingProject] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [outcome, setOutcome] = useState<AddMemberOutcome | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [detailId, setDetailId] = useState("");
  const [registered, setRegistered] = useState<Connection | null>(null);
  const navigation = useRef(0);
  const catalogNavigation = useRef(0);
  const viewingCatalog = useRef(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const commands = useCommands();
  const locked = commands.pending || commands.view.state !== "empty";
  const holdsDraft = locked && (registering || screen === "create");

  function setProjectCatalog(open: boolean) {
    if (viewingCatalog.current === open) return;
    viewingCatalog.current = open;
    if (!open) {
      // Seal the outgoing view before React unmounts it and before another
      // project read can yield. The child uses this same document waterline.
      void window.workbench.closeCatalog({ n: ++catalogNavigation.current });
    }
    setCatalogOpen(open);
  }

  function go(next: Screen) {
    setProjectCatalog(false);
    navigation.current++;
    setScreen(next);
    setOpenId(null);
    setSnapshot(null);
    setProjectError("");
    setRegistering(false);
    setStartingProject(false);
    setRegistered(null);
    setSheet(false);
    setOutcome(null);
    setInspectorOpen(false);
    setDetailId("");
  }

  function beginProject() {
    if (lists?.connections.length) {
      go("create");
      return;
    }
    // Route before any input or directory authorization is requested, then
    // resume the intended creation after the first connection is recorded.
    go("connections");
    setStartingProject(true);
    setRegistering(true);
  }

  async function openProject(id: string): Promise<number | undefined> {
    go("project");
    setOpenId(id);
    const selection = navigation.current;
    try {
      const result = await window.workbench.getProject({ projectId: id });
      if (navigation.current !== selection) return;
      if (result.ok && result.value.project.id === id) {
        setSnapshot(result.value);
        return selection;
      }
      setProjectError(
        result.ok ? "无法确认所选项目，请重试。" : result.error.message,
      );
    } catch {
      if (navigation.current === selection)
        setProjectError("无法读取项目，请重试。");
    }
  }

  async function applyReceipt(receipt: Receipt, recovered: boolean) {
    switch (receipt.op) {
      case "registerConnection": {
        const connection = receipt.value;
        setLists((current) =>
          current &&
          current.connections.every((item) => item.id !== connection.id)
            ? { ...current, connections: [...current.connections, connection] }
            : current,
        );
        if (startingProject && !recovered) {
          go("create");
        } else {
          go("connections");
          setRegistered(connection);
        }
        break;
      }
      case "createProject": {
        const value = receipt.value;
        setLists((current) =>
          current &&
          current.projects.every((item) => item.id !== value.project.id)
            ? { ...current, projects: [...current.projects, value.project] }
            : current,
        );
        if (recovered) {
          // A creation receipt may predate later additions. Restore the live
          // project through a fresh read, not the historic members in it.
          await openProject(value.project.id);
        } else {
          go("project");
          setOpenId(value.project.id);
          setSnapshot(value);
        }
        break;
      }
      case "addMember": {
        const value = receipt.value;
        if (recovered) {
          const selection = await openProject(value.member.projectId);
          // A successful receipt belongs to this project even if a newer
          // navigation superseded its snapshot; never show it on that screen.
          if (selection !== navigation.current) return;
        }
        setSnapshot((current) =>
          current &&
          current.project.id === value.member.projectId &&
          current.members.every((member) => member.id !== value.member.id)
            ? { ...current, members: [...current.members, value.member] }
            : current,
        );
        setOutcome(value);
        setSheet(true);
        break;
      }
    }
  }

  async function submit(command: Command): Promise<Result<Receipt>> {
    const result = await commands.submit(command);
    if (result.ok) await applyReceipt(result.value, false);
    return result;
  }

  async function recover() {
    const selection = navigation.current;
    const result = await commands.recover();
    // Receipt lookup may settle after the user navigates. The read-only
    // operation can confirm the journal while respecting their newer view.
    if (result?.ok && selection === navigation.current)
      await applyReceipt(result.value, true);
  }

  async function start() {
    setStartupError("");
    try {
      const [projects, connections] = await Promise.all([
        window.workbench.listProjects(),
        window.workbench.listConnections(),
      ]);
      if (!projects.ok || !connections.ok) {
        setStartupError(
          !projects.ok
            ? projects.error.message
            : !connections.ok
              ? connections.error.message
              : "",
        );
        return;
      }
      setLists({ projects: projects.value, connections: connections.value });
      await recover();
    } catch {
      setStartupError("无法读取本地记录，请完整重启应用。");
    }
  }

  useEffect(() => {
    void start();
    // The packaged entry mounts one app. Later retries use the same explicit
    // startup action and only repeat public reads.
  }, []);

  const title =
    screen === "connections"
      ? "连接"
      : screen === "create"
        ? "新建项目"
        : screen === "project"
          ? catalogOpen
            ? "会话"
            : "主会话"
          : "所有项目";
  const coordinator = snapshot?.members.find(
    (member) => member.id === snapshot.project.coordinatorMemberId,
  );
  const details = snapshot?.members.find((member) => member.id === detailId);
  const coordinatorConnection = lists?.connections.find(
    (connection) => connection.id === coordinator?.connectionId,
  );
  const connections = lists?.connections ?? [];
  const target = `发送给 ${identityLabel(coordinatorConnection, connections, coordinator?.name)}`;
  const startupStatus = startupError || (lists ? "" : "正在打开本地记录…");
  const pendingView = commands.view;

  const recoveryNotice =
    pendingView.state === "empty" ? null : (
      <div className="recovery-notice">
        <p role={commands.pending ? "status" : "alert"}>
          {commands.pending
            ? "正在确认本地操作…"
            : pendingView.state === "invalid"
              ? pendingView.message
              : (pendingView.message ?? "有一项本地操作等待确认。")}
        </p>
        {!commands.pending && (
          <div className="actions">
            {pendingView.state === "pending" &&
              pendingView.status !== "missing" && (
                <button type="button" onClick={() => void recover()}>
                  查询回执
                </button>
              )}
            {(pendingView.state === "invalid" ||
              (pendingView.state === "pending" &&
                pendingView.status === "missing")) && (
              <button
                type="button"
                onClick={() => {
                  if (!commands.discard()) return;
                  if (sheet) {
                    setSheet(false);
                    setOutcome(null);
                  } else if (screen === "create") go("projects");
                  else if (registering) setRegistering(false);
                }}
              >
                清除待确认记录
              </button>
            )}
          </div>
        )}
      </div>
    );

  return (
    <div className="app-shell">
      <aside className="side" aria-label="工作台侧栏">
        <div className="wordmark">
          <span className="workbench-mark" aria-hidden="true" />
          Workbench
        </div>
        <nav aria-label="项目">
          <button
            className="nav-item"
            type="button"
            aria-current={screen === "projects" ? "page" : undefined}
            disabled={holdsDraft}
            onClick={() => go("projects")}
          >
            <span aria-hidden="true" className="folder-mark" />
            所有项目
          </button>
          {lists?.projects.length ? (
            <>
              <p className="nav-caption">工作项目</p>
              <ul className="nav-projects">
                {lists.projects.map((project) => (
                  <li key={project.id}>
                    <button
                      className="nav-item"
                      type="button"
                      aria-current={openId === project.id ? "page" : undefined}
                      disabled={holdsDraft}
                      onClick={() => void openProject(project.id)}
                    >
                      <span className="folder-mark" aria-hidden="true" />
                      <span>{project.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <button
            className="nav-item new-project-nav"
            type="button"
            aria-current={screen === "create" ? "page" : undefined}
            disabled={!lists || locked}
            onClick={beginProject}
          >
            <span aria-hidden="true">＋</span>新建项目
          </button>
        </nav>
        <footer className="side-footer">
          <button
            className="nav-item"
            type="button"
            aria-current={screen === "connections" ? "page" : undefined}
            disabled={holdsDraft}
            onClick={() => go("connections")}
          >
            <span className="connection-mark" aria-hidden="true" />
            连接
          </button>
          <p>本地工作区</p>
        </footer>
      </aside>
      <main className="workspace" aria-label="Agent Workbench">
        <header className="topbar">
          <p className="breadcrumb">
            <strong>{snapshot?.project.name ?? "工作台"}</strong>
            <span aria-hidden="true">/</span>
            <span>{title}</span>
          </p>
          {snapshot && (
            <div className="top-actions">
              <button
                className="inspect-toggle"
                type="button"
                aria-expanded={inspectorOpen}
                aria-controls="project-inspector"
                onClick={() => setInspectorOpen(!inspectorOpen)}
              >
                成员（{snapshot.members.length}）
              </button>
              <span className="member-count">
                {snapshot.members.length} 位成员
              </span>
              <button
                type="button"
                disabled={locked}
                onClick={() => {
                  setOutcome(null);
                  setSheet(true);
                }}
              >
                添加成员
              </button>
            </div>
          )}
        </header>
        <p
          id="startup-status"
          role={startupError ? "alert" : "status"}
          className={startupStatus ? "startup-status" : "sr-only"}
        >
          {startupStatus}
        </p>
        {startupError && (
          <div className="startup-action">
            <button type="button" onClick={() => void start()}>
              重新读取
            </button>
          </div>
        )}
        {lists && !sheet && recoveryNotice}
        {lists && screen === "projects" && (
          <section className="content-page">
            <h1>所有项目</h1>
            {lists.projects.length === 0 ? (
              <div className="page-empty">
                <span className="empty-symbol" aria-hidden="true">
                  <span className="folder-mark" />
                </span>
                <h2>还没有项目</h2>
                <p>选择一个本地文件夹，添加成员并指定主 Agent。</p>
                <div className="actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={locked}
                    onClick={beginProject}
                  >
                    创建第一个项目
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      go("connections");
                      setRegistering(true);
                    }}
                    disabled={locked}
                  >
                    登记连接
                  </button>
                </div>
              </div>
            ) : (
              <ul className="record-list">
                {lists.projects.map((project) => (
                  <li key={project.id}>
                    <button
                      className="project-row"
                      type="button"
                      aria-label={`打开项目 ${project.name}`}
                      onClick={() => void openProject(project.id)}
                    >
                      <span className="folder-mark" aria-hidden="true" />
                      <span>
                        <strong>{project.name}</strong>
                        <small>{project.rootPath}</small>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
        {lists && screen === "connections" && (
          <section className="content-page">
            <h1>你的连接</h1>
            <p className="page-description">
              {startingProject
                ? "创建项目需要先登记一个连接。"
                : "登记接入渠道，在项目里选择参与成员。"}
            </p>
            <div className="connections-layout">
              <div>
                {!registering && (
                  <button
                    className="primary"
                    type="button"
                    disabled={locked}
                    onClick={() => {
                      setRegistered(null);
                      setRegistering(true);
                    }}
                  >
                    登记连接
                  </button>
                )}
                {registered && (
                  <p className="receipt-notice" role="status">
                    已登记连接：{identityLabel(registered, connections)}
                  </p>
                )}
                {registering && (
                  <ConnectionForm
                    locked={locked}
                    onSubmit={submit}
                    onCancel={() => {
                      if (startingProject) go("projects");
                      else setRegistering(false);
                    }}
                  />
                )}
                {lists.connections.length === 0 ? (
                  <div className="inline-empty">
                    <p>还没有连接</p>
                    <small>登记后即可将该连接选为项目成员。</small>
                  </div>
                ) : (
                  <ul className="record-list" aria-label="已登记连接">
                    {lists.connections.map((connection) => (
                      <li className="connection-row" key={connection.id}>
                        <span>
                          <strong>
                            {identityLabel(connection, connections)}
                          </strong>
                        </span>
                        <span className="status-chip">{connectionStatus}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <aside className="form-aside">
                <h2>连接与项目成员</h2>
                <p>连接记录渠道名称。成员的显示名和职责由各项目设置。</p>
                <p>登记保存在本机。连接尚未验证时，无法启动会话或发送消息。</p>
              </aside>
            </div>
          </section>
        )}
        {lists && screen === "create" && (
          <section className="content-page">
            <h1>新建项目</h1>
            <p className="page-description">
              先选择文件夹和成员，再指定主 Agent。
            </p>
            <ProjectForm
              connections={lists.connections}
              locked={locked}
              onSubmit={submit}
              onCancel={() => go("projects")}
            />
          </section>
        )}
        {lists && screen === "project" && !snapshot && (
          <section className="content-page">
            <p role={projectError ? "alert" : "status"}>
              {projectError || "正在读取项目…"}
            </p>
            {projectError && openId && (
              <button type="button" onClick={() => void openProject(openId)}>
                重新读取
              </button>
            )}
          </section>
        )}
        {lists && snapshot && coordinator && (
          <div className="project-layout">
            <section
              className="conversation"
              aria-label={catalogOpen ? "项目会话" : "主会话"}
            >
              <div className="conversation-header">
                <h1>{snapshot.project.name}</h1>
                <p className="directory-label">{snapshot.project.rootPath}</p>
                {snapshot.directoryStatus === "unavailable" && (
                  <p className="form-error" role="status">
                    项目文件夹当前不可用。
                  </p>
                )}
              </div>
              <nav className="project-views" aria-label="项目视图">
                <button
                  type="button"
                  aria-pressed={!catalogOpen}
                  onClick={() => setProjectCatalog(false)}
                >
                  主会话
                </button>
                <button
                  type="button"
                  aria-pressed={catalogOpen}
                  onClick={() => setProjectCatalog(true)}
                >
                  会话
                </button>
              </nav>
              {catalogOpen ? (
                <SessionCatalog
                  key={snapshot.project.id}
                  api={window.workbench}
                  projectId={snapshot.project.id}
                  navigation={catalogNavigation}
                />
              ) : (
                <div className="conversation-empty">
                  <span className="empty-symbol" aria-hidden="true">
                    <span className="conversation-mark" />
                  </span>
                  <h2>还没有会话消息</h2>
                </div>
              )}
              <div className="composer">
                <label htmlFor="message">{target}</label>
                <textarea
                  id="message"
                  rows={2}
                  disabled
                  aria-describedby="compose-reason"
                  placeholder="消息输入暂不可用"
                />
                <div>
                  <p id="compose-reason">
                    {coordinatorConnection?.status === "unverified"
                      ? "主 Agent 的连接尚未验证，暂时无法发送消息。"
                      : "无法读取主 Agent 的连接，暂时无法发送消息。"}
                  </p>
                  <button type="button" disabled>
                    发送
                  </button>
                </div>
              </div>
            </section>
            <aside
              id="project-inspector"
              className={`inspector${inspectorOpen ? " is-open" : ""}`}
              aria-label="项目成员"
            >
              <h2>当前协作</h2>
              <p className="section-label">项目成员</p>
              <ul>
                {snapshot.members.map((member) => {
                  const label = identityLabel(
                    connections.find((item) => item.id === member.connectionId),
                    connections,
                    member.name,
                  );
                  return (
                    <li key={member.id}>
                      <button
                        className="member-row"
                        type="button"
                        aria-pressed={member.id === detailId}
                        aria-label={`${label} · ${roleLabels[member.role]}`}
                        onClick={() =>
                          setDetailId(member.id === detailId ? "" : member.id)
                        }
                      >
                        <span className="avatar" aria-hidden="true">
                          {[...member.name][0]}
                        </span>
                        <span>
                          <strong>{label}</strong>
                          <small>{roleLabels[member.role]}</small>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {details && (
                <section className="member-details" aria-label="成员详情">
                  <h3>
                    {identityLabel(
                      connections.find(
                        (item) => item.id === details.connectionId,
                      ),
                      connections,
                      details.name,
                    )}
                  </h3>
                  <p>{roleLabels[details.role]}</p>
                  <p>{connectionStatus}</p>
                </section>
              )}
            </aside>
            {sheet &&
              (!outcome ||
                outcome.member.projectId === snapshot.project.id) && (
                <MemberSheet
                  project={snapshot.project}
                  connections={lists.connections}
                  locked={locked}
                  pending={commands.pending}
                  outcome={outcome}
                  onSubmit={submit}
                  recoveryNotice={recoveryNotice}
                  onDismiss={() => {
                    setSheet(false);
                    setOutcome(null);
                  }}
                />
              )}
          </div>
        )}
      </main>
    </div>
  );
}
