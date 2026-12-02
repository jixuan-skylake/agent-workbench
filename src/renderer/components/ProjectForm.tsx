/**
 * Collect local folder authorization and member assignments for one new
 * project. The picker supplies a leased token; the displayed path is never
 * written as a command input. Radio selection guarantees at most one lead.
 */
import { useRef, useState } from "react";
import type {
  Connection,
  DirectoryChoice,
  MemberRole,
  Result,
} from "../../shared/contracts.js";
import { MAX_MEMBERS } from "../../shared/validation.js";
import { useFormCommand, type Command, type Receipt } from "../commands.js";
import {
  connectionStatus,
  fieldError,
  providerLabels,
  roleLabels,
} from "../labels.js";

interface Props {
  connections: Connection[];
  locked: boolean;
  onSubmit: (command: Command) => Promise<Result<Receipt>>;
  onCancel: () => void;
  onConnections: () => void;
}

type InitialMember = { connectionId: string; name: string; role: MemberRole };

export function ProjectForm({
  connections,
  locked,
  onSubmit,
  onCancel,
  onConnections,
}: Props) {
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState<DirectoryChoice | null>(null);
  const [members, setMembers] = useState<InitialMember[]>([]);
  const [coordinator, setCoordinator] = useState("");
  const [choosing, setChoosing] = useState(false);
  const picker = useRef(false);
  const form = useFormCommand(onSubmit);

  async function choose() {
    if (picker.current || locked) return;
    picker.current = true;
    setChoosing(true);
    try {
      const result = await window.workbench.chooseDirectory();
      if (!result.ok) form.report(result.error);
      else if (result.value) {
        form.edit();
        setDirectory(result.value);
      }
    } catch {
      form.report({
        code: "SERVICE_UNAVAILABLE",
        message: "无法打开文件夹选择器，请重试。",
      });
    } finally {
      picker.current = false;
      setChoosing(false);
    }
  }

  function pickMember(connection: Connection, selected: boolean) {
    form.edit();
    if (selected) {
      setMembers([
        ...members,
        {
          connectionId: connection.id,
          name: connection.name,
          role: "implementer",
        },
      ]);
    } else {
      setMembers(
        members.filter((member) => member.connectionId !== connection.id),
      );
      if (coordinator === connection.id) setCoordinator("");
    }
  }

  function editMember(
    connectionId: string,
    changes: Partial<Pick<InitialMember, "name" | "role">>,
  ) {
    form.edit();
    setMembers(
      members.map((member) =>
        member.connectionId === connectionId
          ? { ...member, ...changes }
          : member,
      ),
    );
  }

  return (
    <form
      id="project-form"
      className="project-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (locked || picker.current) return;
        if (!directory) {
          form.report({
            code: "VALIDATION_ERROR",
            field: "directoryToken",
            message: "请选择项目文件夹。",
          });
          return;
        }
        void form.send((requestId) => ({
          op: "createProject",
          payload: {
            requestId,
            name,
            directoryToken: directory.token,
            members: members.map((member) => ({
              ...member,
              role:
                member.connectionId === coordinator
                  ? "coordinator"
                  : member.role,
            })),
          },
        }));
      }}
    >
      <fieldset disabled={locked || choosing}>
        <legend className="sr-only">项目与成员</legend>
        <div className="field">
          <label htmlFor="project-name">项目名称</label>
          <input
            id="project-name"
            autoFocus
            value={name}
            {...fieldError(form.error, "name")}
            onChange={(event) => {
              form.edit();
              setName(event.target.value);
            }}
          />
          <p className="hint">输入 1–80 个字符。</p>
        </div>
        <div className="field">
          <span className="field-label">项目文件夹</span>
          <p
            className={directory ? "directory-path" : "directory-path hint"}
            id="directory-choice"
          >
            {directory?.displayPath ?? "还未选择文件夹"}
          </p>
          <button
            type="button"
            onClick={() => void choose()}
            aria-describedby={
              form.error?.field === "directoryToken"
                ? "directory-choice form-error"
                : "directory-choice"
            }
          >
            {choosing
              ? "正在选择…"
              : directory
                ? "重新选择文件夹"
                : "选择文件夹"}
          </button>
        </div>
        <fieldset
          className="member-choices"
          {...fieldError(form.error, "members")}
        >
          <legend>项目成员</legend>
          <p className="hint">
            选择参与成员，并指定唯一一位主协调者。显示名可填写 1–40 个字符。
          </p>
          {connections.length === 0 ? (
            <div className="inline-empty">
              <p>先登记连接，再创建项目。</p>
              <button type="button" onClick={onConnections}>
                前往连接
              </button>
            </div>
          ) : (
            connections.map((connection) => {
              const index = members.findIndex(
                (member) => member.connectionId === connection.id,
              );
              const member = members[index];
              return (
                <div className="member-choice" key={connection.id}>
                  <label className="choice-heading">
                    <input
                      type="checkbox"
                      checked={Boolean(member)}
                      aria-label={`加入 ${connection.name}`}
                      disabled={!member && members.length >= MAX_MEMBERS}
                      onChange={(event) =>
                        pickMember(connection, event.target.checked)
                      }
                    />
                    <span>
                      <strong>{connection.name}</strong>
                      <small>
                        {providerLabels[connection.provider]} ·{" "}
                        {connectionStatus}
                      </small>
                    </span>
                  </label>
                  {member && (
                    <div className="choice-fields">
                      <div className="field">
                        <label htmlFor={`name-${connection.id}`}>显示名</label>
                        <input
                          id={`name-${connection.id}`}
                          aria-label={`${connection.name} 显示名`}
                          value={member.name}
                          {...fieldError(form.error, `members.${index}.name`)}
                          onChange={(event) =>
                            editMember(connection.id, {
                              name: event.target.value,
                            })
                          }
                        />
                      </div>
                      <div className="field">
                        <label htmlFor={`role-${connection.id}`}>职责</label>
                        <select
                          id={`role-${connection.id}`}
                          aria-label={`${connection.name} 职责`}
                          value={
                            coordinator === connection.id
                              ? "coordinator"
                              : member.role
                          }
                          disabled={coordinator === connection.id}
                          onChange={(event) =>
                            editMember(connection.id, {
                              role: event.target.value as MemberRole,
                            })
                          }
                        >
                          {coordinator === connection.id && (
                            <option value="coordinator">
                              {roleLabels.coordinator}
                            </option>
                          )}
                          {(["implementer", "reviewer", "tester"] as const).map(
                            (role) => (
                              <option key={role} value={role}>
                                {roleLabels[role]}
                              </option>
                            ),
                          )}
                        </select>
                      </div>
                      <label className="radio-label">
                        <input
                          type="radio"
                          name="coordinator"
                          checked={coordinator === connection.id}
                          aria-label={`${connection.name} 设为主协调者`}
                          onChange={() => {
                            form.edit();
                            setCoordinator(connection.id);
                          }}
                        />
                        设为主协调者
                      </label>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </fieldset>
        {form.error && (
          <p role="alert" className="form-error" id="form-error">
            {form.error.message}
          </p>
        )}
      </fieldset>
      <aside className="form-aside">
        <h2>从主协调者开始</h2>
        <p>
          普通消息以项目的主协调者为目标。创建项目只保存成员、职责和文件夹。
        </p>
        <p>
          项目创建后仍可添加成员。连接尚未验证时，可以设置成员，暂时无法发送消息或派工。
        </p>
        <div className="actions">
          <button
            className="primary"
            type="submit"
            disabled={locked || choosing || connections.length === 0}
          >
            创建项目
          </button>
          <button
            type="button"
            disabled={locked || choosing}
            onClick={onCancel}
          >
            取消
          </button>
        </div>
      </aside>
    </form>
  );
}
