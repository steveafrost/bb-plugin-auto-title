import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { SettingsSnapshot, SettingsUpdate, sourceContract } from "./contracts";
import { endpoint } from "./endpoint";
import "./app.css";

type Rpc = { call(method: "settings.get", input: null): Promise<SettingsSnapshot>; call(method: "settings.update", input: SettingsUpdate): Promise<SettingsSnapshot> };
type StoreState = { snapshot?: SettingsSnapshot; loading: boolean; refreshing: boolean; loadError: boolean };

const MIN_INTERVAL = 1;
const MAX_INTERVAL = 100;
const SAVED_NOTE_MS = 2_000;
const INTERVAL_ERROR = `Enter a whole number from ${MIN_INTERVAL} to ${MAX_INTERVAL}`;
const URL_ERROR = "Enter an HTTPS URL without credentials, a query, or a fragment. HTTP works only on localhost.";

// One snapshot for both sections: they mount together and share one request.
const INITIAL: StoreState = { loading: true, refreshing: false, loadError: false };
let state = INITIAL;
const listeners = new Set<() => void>();
// Counts every request, so a read that an update overtook cannot replace newer values.
let requestSeq = 0;
let reading: Promise<void> | undefined;
// Updates run one after another, so each reply is newer than the one before it.
let updates: Promise<unknown> = Promise.resolve();

function setState(next: Partial<StoreState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function read(rpc: Rpc): Promise<void> {
  if (reading) return reading;
  const request = ++requestSeq;
  setState({ refreshing: true, loadError: false });
  const current: Promise<void> = rpc.call("settings.get", null).then(
    (snapshot) => { if (requestSeq === request) setState({ snapshot }); },
    () => { if (requestSeq === request) setState({ loadError: true }); },
  ).finally(() => {
    // After a reset, this request no longer owns the state.
    if (reading !== current) return;
    reading = undefined;
    setState({ loading: false, refreshing: false });
  });
  reading = current;
  return current;
}
function update(rpc: Rpc, patch: SettingsUpdate): Promise<SettingsSnapshot> {
  const result = updates.catch(() => {}).then(async () => {
    const request = ++requestSeq;
    const snapshot = await rpc.call("settings.update", patch);
    // A later update or refresh carries newer values.
    if (requestSeq === request) setState({ snapshot, loadError: false });
    return snapshot;
  });
  updates = result;
  return result;
}
/** For tests, which render one page after another. */
export function resetSettingsStore() {
  requestSeq++;
  reading = undefined;
  updates = Promise.resolve();
  state = INITIAL;
  for (const listener of listeners) listener();
}

function useSettingsStore() {
  const rpc = useRpc<typeof sourceContract>() as Rpc;
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const current = useSyncExternalStore(subscribe, () => state, () => state);
  useEffect(() => { if (!state.snapshot) void read(rpcRef.current); }, []);
  return {
    ...current,
    refresh: () => read(rpcRef.current),
    update: (patch: SettingsUpdate) => update(rpcRef.current, patch),
  };
}

/** Whether the component is still mounted, for work that ends after an await. */
function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

function sourceDescription(source: string) {
  if (source === "automatic") return "Tries your custom endpoint first, then BB Cloud, AI plugins and the thread provider.";
  if (source === "provider") return "Runs a model the thread provider offers in a hidden helper thread. Provider fees may apply.";
  return "Uses only this source, with no automatic fallback.";
}

function validUrl(value: string) {
  if (!value.trim()) return true;
  try { return !!endpoint(value); } catch { return false; }
}

function RefreshIcon() {
  return <svg className="at-icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
  </svg>;
}
function Chevron({ open }: { open: boolean }) {
  return <svg className="at-icon at-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d={open ? "m6 9 6 6 6-6" : "m9 6 6 6-6 6"} /></svg>;
}

function Field({ id, label, badges, description, error, children }: { id: string; label: string; badges?: ReactNode; description: string; error?: string; children: ReactNode }) {
  return <div className="at-field">
    <div className="at-field__text">
      <div className="at-field__head"><label className="at-label" htmlFor={id}>{label}</label>{badges}</div>
      <p className="at-desc" id={`${id}-desc`}>{description}</p>
      {error && <p className="at-note at-note--error" id={`${id}-error`} role="alert">{error}</p>}
    </div>
    <div className="at-field__control">{children}</div>
  </div>;
}

function EndpointEditor({ snapshot, update, note }: { snapshot: SettingsSnapshot; update: (patch: SettingsUpdate) => Promise<SettingsSnapshot>; note?: string }) {
  const id = useId();
  const mounted = useMounted();
  // An undefined draft follows the saved value.
  const [urlDraft, setUrlDraft] = useState<string>();
  const [modelDraft, setModelDraft] = useState<string>();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"save" | "clear">();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(savedTimer.current), []);

  const url = urlDraft ?? snapshot.customUrl;
  const model = modelDraft ?? snapshot.customModel;
  const dirty = url.trim() !== snapshot.customUrl || model.trim() !== snapshot.customModel || key.trim() !== "";
  const urlOk = validUrl(url);
  const edited = urlDraft !== undefined || modelDraft !== undefined || key !== "";

  function reset() {
    setUrlDraft(undefined);
    setModelDraft(undefined);
    setKey("");
    setError("");
  }
  async function run(kind: "save" | "clear", patch: SettingsUpdate, failure: string) {
    setBusy(kind);
    setError("");
    setSaved(false);
    clearTimeout(savedTimer.current);
    try {
      await update(patch);
      if (!mounted.current) return;
      if (kind === "save") reset();
      setSaved(true);
      savedTimer.current = setTimeout(() => { if (mounted.current) setSaved(false); }, SAVED_NOTE_MS);
    } catch {
      if (mounted.current) setError(failure);
    } finally {
      if (mounted.current) setBusy(undefined);
    }
  }
  const save = () => {
    if (!dirty || !urlOk || busy) return;
    const apiKey = key.trim();
    void run("save", { customUrl: url.trim(), customModel: model.trim(), ...(apiKey ? { customApiKey: apiKey } : {}) }, "Could not save the custom endpoint. Check the values and try again.");
  };

  return <form className="at-editor" aria-busy={!!busy} aria-label="Custom endpoint" noValidate onSubmit={(event) => { event.preventDefault(); save(); }}>
    {note && <p className="at-desc at-editor__note">{note}</p>}
    <Field id={`${id}-url`} label="Endpoint URL" description="OpenAI-compatible chat completions. Use HTTPS except on localhost." error={urlOk ? undefined : URL_ERROR}>
      <input className="at-input" readOnly={!!busy} id={`${id}-url`} type="url" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://api.example.com/v1/chat/completions"
        value={url} aria-invalid={!urlOk} aria-describedby={`${id}-url-desc${urlOk ? "" : ` ${id}-url-error`}`} onChange={(event) => setUrlDraft(event.target.value)} />
    </Field>
    <Field id={`${id}-model`} label="Model" description="Use the model ID from your endpoint.">
      <input className="at-input" readOnly={!!busy} id={`${id}-model`} type="text" autoComplete="off" spellCheck={false} placeholder="gpt-4.1-mini"
        value={model} aria-describedby={`${id}-model-desc`} onChange={(event) => setModelDraft(event.target.value)} />
    </Field>
    <Field id={`${id}-key`} label="API key" description="Stored only on the BB server."
      badges={snapshot.customApiKeySet && <span className="at-badge at-badge--ok">Key saved</span>}>
      <div className="at-inline">
        <input className="at-input" readOnly={!!busy} id={`${id}-key`} type="password" autoComplete="off" spellCheck={false}
          placeholder={snapshot.customApiKeySet ? "Enter to replace" : "Optional"}
          value={key} aria-describedby={`${id}-key-desc`} onChange={(event) => setKey(event.target.value)} />
        {snapshot.customApiKeySet && <button type="button" className="at-btn at-btn--ghost" disabled={!!busy}
          onClick={() => void run("clear", { customApiKey: null }, "Could not clear the API key. Try again.")}>{busy === "clear" ? "Clearing…" : "Clear"}</button>}
      </div>
    </Field>
    <div className="at-actions">
      {error ? <span className="at-note at-note--error" role="alert">{error}</span>
        : <span className="at-note at-note--ok" role="status">{saved && !dirty ? "Saved" : ""}</span>}
      {edited && <button type="button" className="at-btn at-btn--ghost" disabled={!!busy} onClick={reset}>Reset</button>}
      <button type="submit" className="at-btn at-btn--primary" disabled={!dirty || !urlOk || !!busy}>{busy === "save" ? "Saving…" : "Save endpoint"}</button>
    </div>
  </form>;
}

function TitleModelSection() {
  const id = useId();
  const mounted = useMounted();
  const { snapshot, loading, refreshing, loadError, refresh, update } = useSettingsStore();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  const selected = snapshot?.choices.find((choice) => choice.id === snapshot.modelSource);
  const custom = snapshot?.modelSource === "custom";
  const hasUrl = !!snapshot?.customUrl.trim();
  const hasModel = !!snapshot?.customModel.trim();
  const configured = hasUrl && hasModel;
  const partial = !configured && (hasUrl || hasModel || snapshot?.customApiKeySet);
  const description = selected && sourceDescription(selected.id);
  const endpointNote = snapshot?.modelSource !== "automatic"
    ? "To use this endpoint, select Automatic or Custom endpoint."
    : partial ? "Automatic skips this endpoint until both URL and model are saved." : undefined;

  async function selectSource(modelSource: string) {
    setSaving(true);
    setSaveError(false);
    try {
      await update({ modelSource });
    } catch {
      if (mounted.current) setSaveError(true);
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  let status: { tone: "error" | "warn" | "muted"; text: string } | undefined;
  if (saving) status = { tone: "muted", text: "Saving source…" };
  else if (saveError) status = { tone: "error", text: "Could not save the model source. Refresh the list and try again." };
  else if (loadError) status = { tone: "error", text: snapshot ? "Could not refresh the model sources." : "Could not load the settings. Refresh to try again." };
  else if (snapshot && !selected) status = { tone: "warn", text: "Choose another source." };
  else if (selected && !selected.status.ready) {
    const missing = hasUrl ? "a model" : hasModel ? "an endpoint URL" : "an endpoint URL and model";
    const action = custom ? `Add ${missing} to start checking titles.` : "Choose another source or refresh to check again.";
    status = { tone: "warn", text: selected.status.message || action };
  } else if (selected?.status.message) status = { tone: "muted", text: selected.status.message };

  const describedBy = [description && `${id}-source-desc`, status && `${id}-source-status`].filter(Boolean).join(" ");
  return <div className="at-card at-divided">
    <div className="at-row">
      <div className="at-field">
        <div className="at-field__text">
          <label className="at-label" htmlFor={`${id}-source`}>Model source</label>
          {description && <p className="at-desc" id={`${id}-source-desc`}>{description}</p>}
        </div>
        <div className="at-field__control at-inline">
          <span className="at-select">
            <select id={`${id}-source`} value={snapshot?.modelSource ?? ""} disabled={!snapshot || saving} aria-describedby={describedBy || undefined}
              onChange={(event) => void selectSource(event.target.value)}>
              {!snapshot && <option value="">{loading ? "Loading sources…" : "Sources unavailable"}</option>}
              {snapshot && !selected && <option value={snapshot.modelSource}>Unavailable source</option>}
              {snapshot?.choices.map(({ id: choiceId, name, status: choiceStatus }) => <option key={choiceId} value={choiceId}>{name}{choiceStatus.ready ? "" : " — not ready"}</option>)}
            </select>
          </span>
          <button type="button" className="at-icon-btn" aria-label="Refresh sources" title="Refresh sources" data-busy={refreshing || undefined}
            disabled={refreshing || saving} onClick={() => { setSaveError(false); void refresh(); }}><RefreshIcon /></button>
        </div>
      </div>
      {status && <p id={`${id}-source-status`} className={`at-status at-status--${status.tone}`} role={status.tone === "error" ? "alert" : "status"}><span className="at-status__dot" aria-hidden="true" />{status.text}</p>}
    </div>
    {snapshot && custom && <div className="at-row"><EndpointEditor snapshot={snapshot} update={update} /></div>}
    {snapshot && !custom && <div className="at-row at-row--flush">
      <button type="button" className="at-disclosure" aria-expanded={advanced} aria-controls={`${id}-advanced`} onClick={() => setAdvanced((open) => !open)}>
        <Chevron open={advanced} />
        <span className="at-disclosure__title">Advanced</span>
        <span className="at-disclosure__meta">Custom endpoint</span>
        {(configured || partial) && <span className="at-badge">{configured ? "Configured" : "Incomplete"}</span>}
      </button>
      <div id={`${id}-advanced`} className="at-disclosure__body" hidden={!advanced}>
        {advanced && <EndpointEditor snapshot={snapshot} update={update} note={endpointNote} />}
      </div>
    </div>}
  </div>;
}

function TitleChecksSection() {
  const id = useId();
  const mounted = useMounted();
  const { snapshot, update } = useSettingsStore();
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Only the newest save may change the draft or the messages.
  const saveSeq = useRef(0);
  useEffect(() => () => clearTimeout(savedTimer.current), []);

  const value = draft ?? (snapshot ? String(snapshot.interval) : "");
  const parsed = /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  const valid = Number.isInteger(parsed) && parsed >= MIN_INTERVAL && parsed <= MAX_INTERVAL;
  const invalid = draft !== undefined && !valid;

  async function commit() {
    if (!snapshot || draft === undefined) return;
    if (!valid) return;
    if (parsed === snapshot.interval) { setDraft(undefined); return; }
    const request = ++saveSeq.current;
    const sent = draft;
    setSaving(true);
    setError("");
    setSaved(false);
    clearTimeout(savedTimer.current);
    try {
      await update({ interval: parsed });
      if (!mounted.current || saveSeq.current !== request) return;
      // Text typed during the save stays in the field.
      setDraft((current) => current === sent ? undefined : current);
      setSaved(true);
      savedTimer.current = setTimeout(() => { if (mounted.current) setSaved(false); }, SAVED_NOTE_MS);
    } catch {
      if (mounted.current && saveSeq.current === request) setError("Could not save the interval. Try again.");
    } finally {
      if (mounted.current && saveSeq.current === request) setSaving(false);
    }
  }

  const message = invalid ? INTERVAL_ERROR : error;
  return <div className="at-card at-divided">
    <div className="at-row">
      <div className="at-field at-field--compact">
        <div className="at-field__text">
          <label className="at-label" htmlFor={`${id}-interval`}>Recheck interval</label>
          <p className="at-desc" id={`${id}-interval-desc`}>Only human messages count. Default: 10.</p>
          {message && <p className="at-note at-note--error" id={`${id}-interval-error`} role="alert">{message}</p>}
        </div>
        <div className="at-field__control at-inline">
          <span className="at-note at-note--ok" role="status">{saving ? "Saving…" : saved && draft === undefined ? "Saved" : ""}</span>
          <input className="at-input at-input--number" id={`${id}-interval`} type="number" inputMode="numeric" min={MIN_INTERVAL} max={MAX_INTERVAL} step={1}
            value={value} disabled={!snapshot} aria-invalid={invalid} aria-describedby={`${id}-interval-desc${message ? ` ${id}-interval-error` : ""}`}
            onChange={(event) => { setDraft(event.target.value); setError(""); }}
            onBlur={() => void commit()}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); void commit(); }
              else if (event.key === "Escape") { setDraft(undefined); setError(""); }
            }} />
          <span className="at-suffix" aria-hidden="true">messages</span>
        </div>
      </div>
    </div>
  </div>;
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "model-source", title: "Title model", component: TitleModelSection });
  app.slots.settingsSection({ id: "title-checks", title: "Title checks", component: TitleChecksSection });
});
