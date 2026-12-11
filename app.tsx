import { useEffect, useRef, useState, type CSSProperties } from "react";
import { definePluginApp, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import type { sourceContract } from "./contracts";

type Sources = { selected: string; choices: { id: string; name: string; status: { ready: boolean; message?: string } }[] };

const TEXT = "13px";
const NOTE: CSSProperties = { fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

function ModelPicker() {
  const rpc = useRpc<typeof sourceContract>();
  const { values, isLoading } = useSettings();
  const [data, setData] = useState<Sources>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const mountedRef = useRef(true);
  // Counts every refresh and save, so only the newest request may set state.
  const requestSeqRef = useRef(0);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  async function refresh() {
    const request = ++requestSeqRef.current;
    const newest = () => mountedRef.current && requestSeqRef.current === request;
    setError("");
    setRefreshing(true);
    try {
      const next = await rpcRef.current.call("sources.list", null);
      if (newest()) setData(next);
    } catch {
      if (newest()) setError("Could not load model sources.");
    } finally {
      if (newest()) { setLoading(false); setRefreshing(false); }
    }
  }
  // Runs once when settings arrive, and again when a setting that changes the
  // list is edited. Waiting for the settings avoids a second request on mount.
  useEffect(() => { if (!isLoading) void refresh(); }, [isLoading, values?.modelSource, values?.customUrl, values?.customModel]);

  async function save(source: string) {
    const request = ++requestSeqRef.current;
    setBusy(true);
    setRefreshing(false);
    setError("");
    try {
      const result = await rpcRef.current.call("sources.set", { source });
      if (!mountedRef.current) return;
      if (requestSeqRef.current === request) setData((current) => current && { ...current, selected: result.selected });
      // A changed setting triggers the effect above; refresh here only when it cannot.
      if (result.selected === values?.modelSource) void refresh();
    } catch {
      // A newer request owns the error line.
      if (mountedRef.current && requestSeqRef.current === request) setError("Could not save the model source. Refresh the list and try again.");
    } finally {
      // The select is disabled while a save runs, so saves never overlap. A
      // refresh that starts in between must not leave the select disabled.
      if (mountedRef.current) setBusy(false);
    }
  }

  const selected = data?.choices.find((choice) => choice.id === data.selected);
  const waiting = busy || refreshing;
  return <div style={{ display: "grid", gap: 6, maxWidth: 420, fontSize: TEXT }}>
    <label htmlFor="auto-title-source">Model source</label>
    <select id="auto-title-source" value={data?.selected ?? ""} disabled={!data || busy} onChange={(event) => void save(event.target.value)}
      style={{ color: "inherit", background: "var(--background)", border: "1px solid var(--border)", borderRadius: 6, padding: "6px 8px", fontSize: TEXT }}>
      {!data && <option value="">{loading ? "Loading sources…" : "Sources unavailable"}</option>}
      {data && !selected && <option value={data.selected}>Unavailable source</option>}
      {data?.choices.map(({ id, name, status }) => <option key={id} value={id}>{name}{status.ready ? "" : " (not ready)"}</option>)}
    </select>
    {/* One reserved line, so the button below does not move when text appears. */}
    <div style={{ minHeight: "1.25em", lineHeight: "1.25em" }}>
      {error
        ? <div role="alert" style={{ ...NOTE, color: "var(--destructive)" }}>{error}</div>
        : selected?.status.message && <div title={selected.status.message} style={{ ...NOTE, color: "var(--muted-foreground)" }}>{selected.status.message}</div>}
    </div>
    <button type="button" onClick={() => void refresh()} disabled={waiting}
      style={{ justifySelf: "start", padding: "4px 0", fontSize: TEXT, textDecoration: "underline", cursor: waiting ? "default" : "pointer" }}>
      {refreshing ? "Refreshing…" : "Refresh sources"}
    </button>
  </div>;
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "model-source", title: "Title model", description: "Automatic tries your endpoint, BB Cloud, installed AI plugins, then the thread provider.", component: ModelPicker });
});
