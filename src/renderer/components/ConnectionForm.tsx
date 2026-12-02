/** Register a local channel name. No credentials, account checks or provider process are involved. */
import { useState } from "react";
import type { Provider, Result } from "../../shared/contracts.js";
import { useFormCommand, type Command, type Receipt } from "../commands.js";
import { fieldError, providerLabels } from "../labels.js";

interface Props {
  locked: boolean;
  onSubmit: (command: Command) => Promise<Result<Receipt>>;
  onCancel: () => void;
}

export function ConnectionForm({ locked, onSubmit, onCancel }: Props) {
  const [customName, setCustomName] = useState<string | null>(null);
  const [provider, setProvider] = useState<Provider>("codex");
  const suggestedName = providerLabels[provider];
  const form = useFormCommand(onSubmit);

  return (
    <form
      className="connection-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (locked) return;
        void form.send((requestId) => ({
          op: "registerConnection",
          payload: {
            requestId,
            name: customName?.trim() ? customName : suggestedName,
            provider,
          },
        }));
      }}
    >
      <fieldset disabled={locked}>
        <legend>登记连接</legend>
        <div className="field">
          <label htmlFor="connection-name">自定义连接名称（可选）</label>
          <input
            id="connection-name"
            autoFocus
            value={customName ?? suggestedName}
            {...fieldError(form.error, "name")}
            onChange={(event) => {
              form.edit();
              setCustomName(
                event.target.value === suggestedName
                  ? null
                  : event.target.value,
              );
            }}
          />
          <p className="hint">默认使用渠道名称。可填写 1–40 个字符作为称呼。</p>
        </div>
        <div className="field">
          <label htmlFor="provider">渠道</label>
          <select
            id="provider"
            value={provider}
            {...fieldError(form.error, "provider")}
            onChange={(event) => {
              form.edit();
              setProvider(event.target.value as Provider);
            }}
          >
            {Object.entries(providerLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        {form.error && (
          <p role="alert" className="form-error" id="form-error">
            {form.error.message}
          </p>
        )}
        <div className="actions">
          <button type="submit" className="primary">
            保存连接
          </button>
          <button type="button" onClick={onCancel}>
            取消
          </button>
        </div>
      </fieldset>
    </form>
  );
}
