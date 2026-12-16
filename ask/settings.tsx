import { useState } from "react";
import { useAsk } from "./context";

export const names = {
  ollama: "Ollama",
  openui: "OpenUI Cloud",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  custom: "Custom endpoint",
};
type Provider = keyof typeof names;
export interface Settings {
  provider: Provider;
  model: string;
  baseUrl: string;
  hasKey: boolean;
  revision: string;
}
export function Disclosure({
  provider,
  baseUrl,
}: Pick<Settings, "provider" | "baseUrl">) {
  if (provider === "ollama") return null;
  return (
    <p className="ask-disclosure">
      Your question and matching notes will be sent to{" "}
      <bdi>
        {provider === "custom" ? baseUrl || "your endpoint" : names[provider]}
      </bdi>
      .
    </p>
  );
}
export function SettingsPanel({
  current,
  save,
  close,
}: {
  current: Settings | null;
  save: (s: Settings) => void;
  /** Absent on the Settings page, where there is nothing to cancel back to. */
  close?: () => void;
}) {
  const { api, demo } = useAsk();
  const [provider, setProvider] = useState<Provider>(
    current?.provider ?? "ollama",
  );
  const [baseUrl, setBaseUrl] = useState(
    current?.provider === "custom" ? current.baseUrl : "",
  );
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const keep =
    provider === current?.provider &&
    current.hasKey &&
    (provider !== "custom" || current.baseUrl === baseUrl);
  return (
    <form
      className="ask-settings"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const model = String(data.get("model") ?? "").trim();
        const apiKey = String(data.get("key") ?? "").trim();
        setSaving(true);
        try {
          save(
            await api<Settings>("/api/ask/configure", {
              provider,
              ...(provider === "custom" ? { baseUrl } : {}),
              ...(model ? { model } : {}),
              ...(apiKey ? { apiKey } : {}),
            }),
          );
        } catch {
          setError(true);
        } finally {
          setSaving(false);
        }
      }}
    >
      <h2>Answer settings</h2>
      <div className="ask-fields">
        <label>
          Provider
          <select
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value as Provider);
              setError(false);
            }}
          >
            {Object.entries(names).map(([id, name]) => (
              <option value={id} key={id}>
                {id === "ollama"
                  ? name + " (on this computer)"
                  : name + " (experimental)"}
              </option>
            ))}
          </select>
        </label>
        {provider === "custom" && (
          <label>
            API base URL
            <input
              value={baseUrl}
              autoComplete="off"
              required
              type="url"
              placeholder="https://example.com/v1"
              onChange={(e) => setBaseUrl(e.target.value.trim())}
            />
          </label>
        )}
        <label>
          Model
          <input
            key={provider}
            name="model"
            defaultValue={provider === current?.provider ? current.model : ""}
            placeholder={
              provider === "openui"
                ? "google/gemini-3.5-flash-free"
                : provider === "ollama"
                  ? "qwen3:8b"
                  : "Provider default"
            }
            required={provider === "custom"}
          />
        </label>
        {provider !== "ollama" && (
          <label>
            API key
            <input
              key={provider + baseUrl}
              type="password"
              name="key"
              placeholder={
                keep ? "Leave empty to keep the saved key" : "Enter a key"
              }
              autoComplete="new-password"
              required={!keep && provider !== "custom"}
            />
          </label>
        )}
      </div>
      <Disclosure provider={provider} baseUrl={baseUrl} />
      {provider !== "ollama" && (
        <details>
          <summary>What gets shared?</summary>
          <p>
            Up to 20 project names with counts and 12 note previews with ids. If
            a named project has no matching notes, Ask includes recent notes
            from it.
          </p>
        </details>
      )}
      {provider === "ollama" && (
        <p>Ollama runs on this computer. No key needed.</p>
      )}
      {provider !== "ollama" && (
        <p>
          Remote providers are experimental. Before each question, Memoir shows
          exactly what will be sent. Your key is kept in Memoir&apos;s settings
          file in your user folder on this computer, without extra encryption.
        </p>
      )}
      {demo && <p>Demo settings disappear when you close Memoir.</p>}
      {error && (
        <p role="alert">
          Could not save. Check your provider, address and model.
        </p>
      )}
      <button disabled={saving} type="submit" className="btn primary">
        Save settings
      </button>{" "}
      {close && (
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
      )}
    </form>
  );
}

function Command({ text }: { text: string }) {
  const [label, setLabel] = useState("Copy");
  return (
    <div className="ask-command">
      <code>{text}</code>
      <button
        type="button"
        className="btn"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setLabel("Copied");
          } catch {
            setLabel("Select the command to copy");
          }
        }}
      >
        {label}
      </button>
    </div>
  );
}
export function Connect({
  model,
  settings,
  retry,
  compact,
}: {
  model?: string;
  settings: () => void;
  retry?: () => void;
  /** Results are already on screen: one line, with the steps behind a button. */
  compact?: boolean;
}) {
  const name = model && /^[\w][\w.:/-]*$/u.test(model) ? model : "qwen3:8b";
  const [open, setOpen] = useState(!compact);
  if (!open)
    return (
      <p className="ask-connect-line">
        No model is connected, so these are plain search results.{" "}
        <button type="button" className="ask-link" onClick={() => setOpen(true)}>
          Connect a model
        </button>
      </p>
    );
  return (
    <section className="ask-connect">
      <h2>Connect a model on this computer</h2>
      <p>
        No model answered. Ask runs a model on your own computer, so nothing
        leaves it.
      </p>
      <ol className="ask-steps">
        <li>
          <strong>Install Ollama</strong> from ollama.com/download, then open
          it. Skip this if you already have it.
        </li>
        <li>
          <strong>Get the model</strong> in a terminal (a few GB, one time):
          <Command text={"ollama pull " + name} />
        </li>
        <li>
          <strong>Ask again</strong> while Ollama is open.
          {retry && (
            <button type="button" className="btn primary" onClick={retry}>
              Try again
            </button>
          )}
        </li>
      </ol>
      <p className="muted">
        Use LM Studio instead? Pick Custom endpoint in settings with
        http://127.0.0.1:1234/v1.{" "}
        <button type="button" className="ask-link" onClick={settings}>
          Open settings
        </button>
      </p>
    </section>
  );
}
