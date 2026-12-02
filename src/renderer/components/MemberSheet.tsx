/**
 * Modal for joining the selected project. Native dialog makes the workspace
 * inert. The explicit keyboard cycle keeps focus inside Electron's webview,
 * including when the submit controls become disabled during receipt recovery.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type {
  AddMemberOutcome,
  Connection,
  MemberRole,
  Project,
  Result,
} from "../../shared/contracts.js";
import { useFormCommand, type Command, type Receipt } from "../commands.js";
import {
  connectionStatus,
  fieldError,
  identityLabel,
  roleLabels,
} from "../labels.js";

interface Props {
  project: Project;
  connections: Connection[];
  locked: boolean;
  pending: boolean;
  outcome: AddMemberOutcome | null;
  recoveryNotice: ReactNode;
  onDismiss: () => void;
  onSubmit: (command: Command) => Promise<Result<Receipt>>;
}

export function MemberSheet({
  project,
  connections,
  locked,
  pending,
  outcome,
  recoveryNotice,
  onDismiss,
  onSubmit,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const resultTitle = useRef<HTMLHeadingElement>(null);
  const [connectionId, setConnectionId] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<MemberRole>("reviewer");
  const form = useFormCommand(onSubmit);

  useLayoutEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    closeButton.current?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus();
    };
  }, []);

  useLayoutEffect(() => {
    if (outcome) resultTitle.current?.focus();
    else if (locked) resultTitle.current?.focus();
  }, [outcome, locked]);

  const title = outcome
    ? outcome.disposition === "added"
      ? "成员已加入"
      : "成员已在项目中"
    : "添加项目成员";

  return (
    <dialog
      ref={dialog}
      className="member-sheet"
      aria-labelledby="sheet-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!locked && !outcome) onDismiss();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const items = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            "button:enabled,input:enabled,select:enabled",
          ),
        );
        const first = items.at(0);
        const last = items.at(-1);
        const active = document.activeElement;
        if (
          !items.some((item) => item === active) ||
          (event.shiftKey ? active === first : active === last)
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }}
    >
      <header className="sheet-header">
        <h2 id="sheet-title" ref={resultTitle} tabIndex={-1}>
          {title}
        </h2>
        <button
          type="button"
          className="icon-button"
          ref={closeButton}
          aria-label="关闭"
          disabled={locked}
          onClick={onDismiss}
        >
          ×
        </button>
      </header>
      {outcome ? (
        <div className="sheet-fill">
          <div className="sheet-content">
            <p className="section-label">{roleLabels[outcome.member.role]}</p>
            <h3>
              {identityLabel(
                connections.find(
                  (item) => item.id === outcome.member.connectionId,
                ),
                connections,
                outcome.member.name,
              )}
            </h3>
            <p className="callout" role="status">
              {outcome.disposition === "added"
                ? "已加入项目 · 尚未派工"
                : "已是项目成员，本次未修改姓名或职责"}
            </p>
          </div>
          <footer className="sheet-footer">
            <button className="primary" type="button" onClick={onDismiss}>
              完成
            </button>
          </footer>
        </div>
      ) : (
        <form
          className="sheet-fill"
          onSubmit={(event) => {
            event.preventDefault();
            if (locked) return;
            if (!connectionId) {
              form.report({
                code: "VALIDATION_ERROR",
                field: "connectionId",
                message: "请选择一个连接。",
              });
              return;
            }
            void form.send((requestId) => ({
              op: "addMember",
              payload: {
                requestId,
                projectId: project.id,
                connectionId,
                name,
                role,
              },
            }));
          }}
        >
          <div className="sheet-content">
            <fieldset disabled={locked}>
              <legend className="sr-only">新成员信息</legend>
              <div className="field">
                <label htmlFor="member-connection">选择连接</label>
                <select
                  id="member-connection"
                  value={connectionId}
                  {...fieldError(form.error, "connectionId")}
                  onChange={(event) => {
                    const chosen = connections.find(
                      (item) => item.id === event.target.value,
                    );
                    form.edit();
                    setConnectionId(event.target.value);
                    setName(chosen?.name ?? "");
                  }}
                >
                  <option value="">选择已登记的连接</option>
                  {connections.map((item) => (
                    <option key={item.id} value={item.id}>
                      {identityLabel(item, connections)}
                    </option>
                  ))}
                </select>
                {connectionId && <p className="hint">{connectionStatus}</p>}
              </div>
              <div className="field">
                <label htmlFor="member-name">成员显示名</label>
                <input
                  id="member-name"
                  value={name}
                  {...fieldError(form.error, "name")}
                  onChange={(event) => {
                    form.edit();
                    setName(event.target.value);
                  }}
                />
                <p className="hint">输入 1–40 个字符。</p>
              </div>
              <div className="field">
                <label htmlFor="member-role">成员职责</label>
                <select
                  id="member-role"
                  value={role}
                  onChange={(event) => {
                    form.edit();
                    setRole(event.target.value as MemberRole);
                  }}
                >
                  {(["implementer", "reviewer", "tester"] as const).map(
                    (value) => (
                      <option key={value} value={value}>
                        {roleLabels[value]}
                      </option>
                    ),
                  )}
                </select>
              </div>
            </fieldset>
            <div className="callout">
              <h3>授权摘要</h3>
              <p>项目名称 · {project.name}</p>
              <p>本次职责 · {roleLabels[role]}</p>
              <p className="hint">
                加入只登记成员及上述范围，暂时不会派工或分享项目内容。
              </p>
            </div>
            {recoveryNotice}
            {form.error && (
              <p id="form-error" className="form-error" role="alert">
                {form.error.message}
              </p>
            )}
          </div>
          <footer className="sheet-footer">
            <button type="submit" className="primary" disabled={locked}>
              {pending ? "正在确认…" : "加入项目"}
            </button>
            <button type="button" disabled={locked} onClick={onDismiss}>
              取消
            </button>
          </footer>
        </form>
      )}
    </dialog>
  );
}
