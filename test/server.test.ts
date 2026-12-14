import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, experimental_scanPublicSdkOnly, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { humanMessages } from "../counting";
import { parseDecision } from "../model";
import { createRoutes, type ModelSettings } from "../routes";
import { createSettingsStore, SETTINGS_KEY } from "../settings-store";
import { createTitleContext, titleMessages } from "../title-context";

vi.mock("../routes", async (importOriginal) => ({
  ...await importOriginal<typeof import("../routes")>(), createRoutes: vi.fn(),
}));
const completion = vi.fn<(input: string, signal?: AbortSignal) => Promise<string>>();
const activeHelpers = new Set<string>();
vi.mocked(createRoutes).mockReturnValue({
  complete: async (input, signal) => parseDecision(await completion(input, signal)),
  choices: async () => [],
  serviceStatus: async () => ({ ready: true }),
  isActiveHelper: (threadId) => activeHelpers.has(threadId),
});
const replacement = JSON.stringify({ verdict: "replace", title: "Check the title" });
afterEach(() => { completion.mockReset(); activeHelpers.clear(); });

const thread = makeThreadResponse({ id: "test-thread" });
const key = `thread:${thread.id}`;
const request = (seq: number, data: Record<string, unknown> = {}) => ({
  seq,
  type: "client/turn/requested",
  data: { initiator: "user", senderThreadId: null, requestId: `creq_${seq}`, input: [{ type: "text", text: `Message ${seq}` }], ...data },
});
const requests = (count: number, from = 1) => Array.from({ length: count }, (_, i) => request(from + i));
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

/** A host database as BB wrote it before 0.5: one JSON value for each setting. */
function legacyDatabase(rows: Record<string, string>, pluginId = "auto-title") {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "auto-title-legacy-")), "bb.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE plugin_settings (plugin_id text NOT NULL, key text NOT NULL, value text NOT NULL, updated_at integer NOT NULL, PRIMARY KEY(plugin_id, key))");
  const insert = db.prepare("INSERT INTO plugin_settings (plugin_id, key, value, updated_at) VALUES (?, ?, ?, 0)");
  for (const [key, value] of Object.entries(rows)) insert.run(pluginId, key, value);
  insert.run("another-plugin", "interval", "77");
  db.close();
  return file;
}
const noLegacyDatabase = () => path.join(mkdtempSync(path.join(tmpdir(), "auto-title-none-")), "bb.db");
const secretFile = (bb: BbPluginApi) => path.join(path.dirname(bb.storage.database().name), "secrets", "customApiKey");
/** The settings the model routes receive: the only reader of the API key. */
const serverSettings = () => (vi.mocked(createRoutes).mock.calls.at(-1)![1] as () => Promise<ModelSettings & { interval: number }>)();
const otherPlugin = { experimental_caller: { kind: "plugin" as const, pluginId: "other" } };

type FixtureOptions = { legacyDbPath?: string; prepare?: (bb: BbPluginApi) => void };
type ThreadsOverride = Partial<Pick<BbPluginApi["sdk"]["threads"], "list" | "stop" | "delete" | "get">>;
async function fixture(initial: ReturnType<typeof request>[] = [], initialTitle: string | null = null, threads: ThreadsOverride = {}, options: FixtureOptions = {}) {
  const legacyDbPath = options.legacyDbPath ?? noLegacyDatabase();
  const load = (bb: BbPluginApi) => plugin(bb, { legacyDbPath });
  const rows = [...initial];
  completion.mockResolvedValue(replacement);
  let current = { ...thread, title: initialTitle };
  const update = vi.fn(async ({ title }: { title?: string | null }) => {
    current = { ...current, title: title ?? null };
    return current;
  });
  const eventList = vi.fn(async (args: Parameters<BbPluginApi["sdk"]["threads"]["events"]["list"]>[0]) =>
    rows.filter((r) => r.seq > Number(args.afterSeq) &&
      (args.beforeSeq === undefined || r.seq < Number(args.beforeSeq)) && args.types?.some((type) => type === r.type))
      .slice(0, Number(args.limit)));
  const get = vi.fn(async (_args: unknown) => current);
  let host = createFakePluginHost({
    pluginId: "auto-title",
    sdk: { threads: { list: async () => [thread], events: { list: eventList }, get, update, ...threads } },
  });
  options.prepare?.(host.bb);
  load(host.bb);
  cleanup.push(() => host.harness.lifecycle.dispose());
  return {
    rows, update, eventList, get,
    service(currentTitle?: string) {
      const prompt = "You create concise titles for coding tasks.\n\nTask:\nPlan a garden irrigation schedule.\n\n" +
        (currentTitle === undefined ? "" : `The thread is currently titled "${currentTitle}". If that title still describes the task as it stands, reply with it unchanged.\n\n`) +
        "Write the title in the language of the task.";
      return host.harness.registrations.aiServiceRegistrations[0]!.complete!(prompt, { signal: new AbortController().signal });
    },
    setOrigin(originPluginId: string) { current = { ...current, originPluginId }; },
    rename(title: string) { current = { ...current, title }; },
    rpc: (method: string, input: unknown = null, caller?: typeof otherPlugin) => host.harness.behavior.callRpc(method, input, caller),
    cli: (...argv: string[]) => host.harness.behavior.runCli(argv),
    retitle: (signal?: AbortSignal) => host.harness.behavior.runCli(["retitle", thread.id], signal ? { signal } : undefined),
    startReconcile: () => host.harness.behavior.runService("reconcile"),
    get bb() { return host.bb; },
    get harness() { return host.harness; },
    async reload() { host = await host.harness.lifecycle.reload(load); },
    // BB sends the current thread DTO with each event.
    emit: (sequence: number) => host.harness.behavior.emitThreadEvent("experimental_thread.events", { thread: current, sequence }),
    reconcile: () => host.harness.behavior.runService("reconcile").done,
  };
}

describe("Auto Title", () => {
  it("does not count hidden helper events or allow an explicit retitle on a helper", async () => {
    const f = await fixture(requests(10));
    f.setOrigin("auto-title");
    await f.emit(10);
    await f.reconcile();
    expect((await f.retitle()).exitCode).not.toBe(0);
    expect(f.eventList).not.toHaveBeenCalled();
    expect(completion).not.toHaveBeenCalled();
    expect(await f.bb.storage.kv.get(key)).toBeUndefined();
  });

  it("keeps 0.3 settings, the saved API key and title records while defaulting the new source to Automatic", async () => {
    const legacyDbPath = legacyDatabase({ interval: "12", customUrl: '"https://llm.example.com/v1/chat/completions"', customModel: '"small-model"' });
    const f = await fixture(requests(9), "Known title", {}, {
      legacyDbPath,
      // The file the host wrote for the secret setting.
      prepare(bb) {
        mkdirSync(path.dirname(secretFile(bb)), { recursive: true });
        writeFileSync(secretFile(bb), "legacy-key", { mode: 0o600 });
      },
    });
    const record = { sequence: 9, count: 9, interval: 12, milestone: 0, titlePolicy: 3, title: { lastMachineTitle: "Known title", protected: false } };
    await f.bb.storage.kv.set(key, record);
    const migrated = { modelSource: "automatic", customUrl: "https://llm.example.com/v1/chat/completions", customModel: "small-model", interval: 12 };
    expect(await f.rpc("settings.get")).toEqual({ ...migrated, customApiKeySet: true, choices: [] });
    expect(await f.bb.storage.kv.get(SETTINGS_KEY)).toEqual(migrated);
    expect(await serverSettings()).toEqual({ ...migrated, customApiKey: "legacy-key" });
    // The key stays in the same file, and the host database is only read.
    expect(readFileSync(secretFile(f.bb), "utf8")).toBe("legacy-key");
    const legacy = new DatabaseSync(legacyDbPath, { readOnly: true });
    expect(legacy.prepare("SELECT count(*) AS n FROM plugin_settings").get()).toEqual({ n: 4 });
    legacy.close();
    await f.reload();
    expect(await f.rpc("sources.list")).toMatchObject({ selected: "automatic" });
    expect(await f.rpc("settings.get")).toMatchObject({ interval: 12, customApiKeySet: true });
    await f.reconcile();
    expect(await f.bb.storage.kv.get(key)).toEqual(record);
    expect(f.update).not.toHaveBeenCalled();
  });

  it("counts a steer request, not its acceptance, and excludes retries and other authors", () => {
    const steer = request(1, { target: { kind: "steer", expectedTurnId: "turn_1" } });
    expect(humanMessages(steer)).toBe(1);
    expect(humanMessages({ type: "turn/input/accepted", data: { clientRequestId: steer.data.requestId } })).toBe(0);
    for (const data of [
      { initiator: "agent" }, { initiator: "system" },
      { senderThreadId: "test-agent" }, { originPluginId: "automations" },
      { retryOfRequestId: "creq_1", retryAttempt: 2 },
    ]) expect(humanMessages(request(2, data))).toBe(0);
    expect(humanMessages(request(3, { inputGroups: [[{}], [{}]] }))).toBe(2);
  });

  it("baselines multipage existing history and serializes overlapping notifications", async () => {
    const f = await fixture(requests(109));
    await f.reconcile();
    expect(f.update).not.toHaveBeenCalled();
    expect(f.eventList).toHaveBeenCalledTimes(2);
    f.rows.push(request(110, { target: { kind: "steer" } }), request(111, { retryOfRequestId: "creq_110" }));
    await Promise.all([f.emit(111), f.emit(110), f.emit(111)]);
    expect(f.update).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id, title: "Check the title" });
    expect(await f.bb.storage.kv.get(key)).toEqual({ sequence: 111, count: 110, milestone: 11, interval: 10, titlePolicy: 3, title: { lastMachineTitle: "Check the title", protected: false } });
  });

  it("reconciles missed pushes after reload, with one refresh for a multi-bucket gap", async () => {
    const f = await fixture(requests(9));
    await f.emit(9);
    f.rows.push(...requests(13, 10));
    await f.reload();
    await f.reconcile();
    await f.emit(23);
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(f.eventList.mock.calls[1]?.[0].afterSeq).toBe("9");
  });

  it("logs a failure without looping, including after reload, and tries the next crossing", async () => {
    const f = await fixture(requests(9));
    await f.reconcile();
    completion.mockRejectedValueOnce(new Error("title service unavailable"));
    f.rows.push(request(10));
    await f.emit(10);
    expect(JSON.stringify(f.harness.logEntries)).toContain("title service unavailable");
    await f.reload();
    await f.reconcile();
    await f.emit(11);
    expect(f.update).not.toHaveBeenCalled();
    expect(completion).toHaveBeenCalledTimes(1);
    f.rows.push(...requests(10, 12));
    await f.emit(21);
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(completion).toHaveBeenCalledTimes(2);
  });

  it("rebases when the interval changes, without retitling an existing thread", async () => {
    const f = await fixture(requests(9));
    await f.reconcile();
    expect((await f.cli("interval", "5")).exitCode).toBe(0);
    await f.emit(9);
    expect(f.update).not.toHaveBeenCalled();
    f.rows.push(request(11));
    await f.emit(11);
    expect(f.update).toHaveBeenCalledTimes(1);
  });

  it("rebases a missed milestone on upgrade from 0.2 even for a known title", async () => {
    const f = await fixture(requests(10), "Old machine title");
    await f.bb.storage.kv.set(key, { sequence: 9, count: 9, interval: 10, milestone: 0,
      title: { lastMachineTitle: "Old machine title", protected: false } });
    await f.reconcile();
    expect(completion).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ titlePolicy: 3, milestone: 1 });
  });

  it("adopts a service-generated first title after reload and replaces it on drift", async () => {
    const f = await fixture(requests(9));
    await f.reconcile();
    f.rename(await f.service());
    await f.reload();
    f.rows.push(request(10));
    completion.mockResolvedValueOnce('{"verdict":"replace","title":"Solar charging system"}');
    await f.emit(10);
    expect(f.update).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id, title: "Solar charging system" });
    expect(JSON.parse(completion.mock.lastCall![0])).toMatchObject({ title: "Check the title", force: false });
  });

  it("keeps a hand rename after a service title and resumes after built-in regeneration", async () => {
    const f = await fixture(requests(9));
    f.rename(await f.service());
    await f.reconcile();
    f.rename("A hand title");
    f.rows.push(request(10));
    await f.emit(10);
    expect(f.update).not.toHaveBeenCalled();
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { lastMachineTitle: "Check the title", protected: true } });
    completion.mockResolvedValueOnce('{"verdict":"replace","title":"Solar charging system"}');
    f.rename(await f.service("A hand title"));
    f.rows.push(...requests(10, 11));
    completion.mockResolvedValueOnce('{"verdict":"keep","title":null}');
    await f.emit(20);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { lastMachineTitle: "Solar charging system", protected: false } });
    expect(JSON.parse(completion.mock.lastCall![0])).toMatchObject({ title: "Solar charging system", force: false });
  });

  it("throws on first-title service failure, so BB can fall back, and keeps an existing title", async () => {
    const f = await fixture(requests(9));
    completion.mockRejectedValue(new Error("proxy unreachable"));
    await expect(f.service()).rejects.toThrow("Auto Title could not generate a first title");
    completion.mockResolvedValue('{"verdict":"keep","title":null}');
    await expect(f.service()).rejects.toThrow("Auto Title could not generate a first title");
    await expect(f.service("A hand title")).rejects.toThrow("the current title was kept");
    // No prompt text became a title, so there is no receipt to adopt.
    expect(await f.bb.storage.kv.get("service-titles:v1")).toBeUndefined();
  });

  it("returns an unchanged title on Regenerate without a receipt, including one with punctuation", async () => {
    const f = await fixture(requests(9));
    for (const title of ["Fix the user's login bug", "Don't retry failed C# builds", "Review PR #2467839 (merge queue)"]) {
      completion.mockResolvedValueOnce(JSON.stringify({ verdict: "replace", title }));
      expect(await f.service(title)).toBe(title);
    }
    expect(await f.bb.storage.kv.get("service-titles:v1")).toBeUndefined();
  });

  it("reads the thread from the event and writes no record while a turn streams without a new message", async () => {
    const f = await fixture(requests(3));
    await f.emit(3);
    const set = vi.spyOn(f.bb.storage.kv, "set");
    const read = vi.spyOn(f.bb.storage.kv, "get");
    f.eventList.mockClear();
    for (const sequence of [4, 5, 6, 6, 5]) await f.emit(sequence);
    expect(f.get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    // A repeated or older sequence costs no read at all.
    expect(read).toHaveBeenCalledTimes(3);
    expect(f.eventList.mock.calls.map(([args]) => args.afterSeq)).toEqual(["3", "4", "5"]);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ sequence: 3, count: 3 });
    // A new human message is counted from the in-memory cursor and written.
    f.rows.push(request(7));
    await f.emit(7);
    expect(f.eventList.mock.lastCall![0].afterSeq).toBe("6");
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ sequence: 7, count: 4 });
    // A title the service wrote is still recorded between messages.
    f.rename(await f.service());
    await f.emit(8);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ sequence: 8, title: { lastMachineTitle: "Check the title", protected: false } });
    // Without an event DTO, such as on a CLI retitle, the thread is read.
    await f.retitle();
    expect(f.get).toHaveBeenCalled();
  });

  it("forgets the in-memory cursor when the thread is deleted", async () => {
    const f = await fixture(requests(3));
    await f.emit(3);
    await f.emit(5);
    await f.harness.behavior.emitThreadEvent("thread.deleted", { thread });
    expect(await f.bb.storage.kv.get(key)).toBeUndefined();
    f.eventList.mockClear();
    await f.emit(5);
    expect(f.eventList.mock.calls[0]?.[0].afterSeq).toBe("0");
  });

  it("allows only a BB client to change the model source", async () => {
    const f = await fixture();
    const routes = vi.mocked(createRoutes).mock.results.at(-1)!.value as ReturnType<typeof createRoutes>;
    const choices = vi.spyOn(routes, "choices").mockResolvedValue([{ id: "cloud", name: "BB Cloud", status: { ready: true } }]);
    cleanup.push(async () => choices.mockRestore());
    await expect(f.rpc("sources.set", { source: "cloud" }, otherPlugin))
      .rejects.toMatchObject({ code: "forbidden", message: "Only a BB client can change the model source" });
    await expect(f.rpc("settings.get", null, otherPlugin))
      .rejects.toMatchObject({ code: "forbidden", message: "Only a BB client can read Auto Title settings" });
    await expect(f.rpc("settings.update", { modelSource: "cloud", customApiKey: "sk-from-plugin" }, otherPlugin))
      .rejects.toMatchObject({ code: "forbidden", message: "Only a BB client can change Auto Title settings" });
    expect(await f.bb.storage.kv.get(SETTINGS_KEY)).toBeUndefined();
    expect((await serverSettings()).customApiKey).toBeUndefined();
    expect(await f.rpc("sources.list", null, otherPlugin)).toMatchObject({ selected: "automatic" });
    expect(await f.harness.behavior.callRpc("sources.set", { source: "cloud" })).toEqual({ selected: "cloud" });
    expect((await f.harness.behavior.runCli(["source", "cloud"])).exitCode).toBe(0);
  });

  it("skips archived and hidden threads on startup and removes the records of deleted threads only", async () => {
    const other = (id: string, extra: Record<string, unknown> = {}) => makeThreadResponse({ id, ...extra });
    const record = { sequence: 1, count: 1, interval: 10, milestone: 0, titlePolicy: 3, title: { lastMachineTitle: null, protected: false } };
    const get = vi.fn(async ({ threadId }: { threadId: string }) => {
      if (threadId === "deleted" || threadId === "gone") throw Object.assign(new Error("not found"), { status: 404 });
      if (threadId === "soft-deleted") return other(threadId, { deletedAt: 1 });
      if (threadId === "unreadable") throw new Error("server busy");
      return other(threadId);
    });
    const f = await fixture(requests(9), null, {
      list: async () => [thread, other("archived", { archivedAt: 1 }), other("hidden", { visibility: "hidden" }), other("soft-deleted", { deletedAt: 1 })] as never,
      get: get as never,
    });
    const kv = f.bb.storage.kv;
    for (const id of ["archived", "hidden", "deleted", "gone", "soft-deleted", "skipped-by-list", "unreadable"]) await kv.set(`thread:${id}`, record);
    await kv.set("service-titles:v1", []);
    await f.reconcile();
    expect((await kv.list()).sort()).toEqual(["service-titles:v1", "settings:v1", "thread:archived", "thread:hidden", "thread:skipped-by-list", "thread:test-thread", "thread:unreadable"]);
    // Only the open thread was caught up; the archived and hidden records are untouched.
    expect(f.eventList.mock.calls.map(([args]) => args.threadId)).toEqual([thread.id]);
    expect(await kv.get("thread:archived")).toEqual(record);
    expect(JSON.stringify(f.harness.logEntries)).toContain("startup reconciliation complete: 1 threads");
  });

  it("keeps every record when the startup listing is aborted", async () => {
    const controller = new AbortController();
    const f = await fixture(requests(9), null, {
      list: async () => { controller.abort(); return Array.from({ length: 100 }, (_, i) => makeThreadResponse({ id: `t${i}` })) as never; },
      get: (async () => { throw Object.assign(new Error("not found"), { status: 404 }); }) as never,
    });
    await f.bb.storage.kv.set("thread:deleted", { sequence: 1, count: 1, interval: 10, milestone: 0 });
    const run = f.harness.behavior.runService("reconcile");
    controller.signal.addEventListener("abort", () => run.controller.abort());
    await run.done;
    expect(await f.bb.storage.kv.get("thread:deleted")).toBeDefined();
  });

  it("does not adopt expired receipts or a first-title receipt for a protected thread", async () => {
    const f = await fixture(requests(9), "Initial hand title");
    await f.reconcile();
    f.rename(await f.service());
    f.rows.push(request(10));
    await f.emit(10);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { lastMachineTitle: null, protected: true } });
    await f.bb.storage.kv.set("service-titles:v1", [{ title: "Old service title", at: Date.now() - 8 * 86400_000, regenerate: true }]);
    f.rename("Old service title");
    f.rows.push(...requests(10, 11));
    await f.emit(20);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { lastMachineTitle: null, protected: true } });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("keeps a fitting title, then replaces it when a later milestone no longer fits", async () => {
    const f = await fixture(requests(9), "Initial title");
    expect((await f.retitle()).exitCode).toBe(0);
    f.update.mockClear();
    completion.mockResolvedValueOnce('{"verdict":"keep","title":null}');
    f.rows.push(request(10));
    await f.emit(10);
    expect(f.update).not.toHaveBeenCalled();
    expect(JSON.parse(completion.mock.lastCall![0])).toMatchObject({ title: "Check the title", force: false, totalMessages: 10 });
    completion.mockResolvedValueOnce('{"verdict":"replace","title":"A different goal"}');
    f.rows.push(...requests(10, 11));
    await f.emit(20);
    expect(f.update).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id, title: "A different goal" });
  });

  it("protects a changed title persistently until an explicit successful retitle", async () => {
    const f = await fixture(requests(9));
    await f.retitle();
    f.rename("Written by Steve");
    f.rows.push(request(10));
    await f.emit(10);
    expect(f.update).toHaveBeenCalledTimes(1);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { lastMachineTitle: "Check the title", protected: true } });
    f.rename("Check the title");
    f.rows.push(...requests(10, 11));
    await f.emit(20);
    expect(completion).toHaveBeenCalledTimes(1);
    f.rename("Another handwritten title");
    expect((await f.retitle()).exitCode).toBe(0);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { lastMachineTitle: "Check the title", protected: false } });
  });

  it("re-reads the title after the model call and respects a concurrent user rename", async () => {
    const f = await fixture(requests(9));
    await f.reconcile();
    completion.mockImplementationOnce(async () => { f.rename("Changed during inference"); return replacement; });
    f.rows.push(request(10));
    await f.emit(10);
    expect(f.update).not.toHaveBeenCalled();
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { protected: true } });
  });

  it("upgrades 0.1.0 counts across a missed milestone without changing the title", async () => {
    const f = await fixture(requests(11), "Unattributed title");
    await f.bb.storage.kv.set(key, { sequence: 9, count: 9, milestone: 0, interval: 10 });
    await f.reconcile();
    expect(await f.bb.storage.kv.get(key)).toEqual({ sequence: 11, count: 11, milestone: 1, interval: 10, titlePolicy: 3, title: { lastMachineTitle: null, protected: true, protectedAt: expect.any(Number) } });
    expect(completion).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
  });

  it("fails closed on free-form or invalid model replies", async () => {
    const f = await fixture(requests(9));
    await f.reconcile();
    completion.mockResolvedValueOnce("a replacement, probably");
    f.rows.push(request(10));
    await f.emit(10);
    expect(f.update).not.toHaveBeenCalled();
    expect(JSON.stringify(f.harness.logEntries)).toContain("Invalid title verdict");
  });

  it("stops startup reconciliation at once when its signal aborts during a title check", async () => {
    const f = await fixture(requests(9));
    await f.reconcile();
    f.rows.push(request(10));
    let seen: AbortSignal | undefined;
    completion.mockImplementationOnce((_input, signal) => new Promise((_resolve, reject) => {
      seen = signal;
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }));
    const run = f.startReconcile();
    await vi.waitFor(() => expect(seen).toBeDefined());
    run.controller.abort();
    await run.done;
    expect(seen!.aborted).toBe(true);
    expect(f.update).not.toHaveBeenCalled();
    const logs = JSON.stringify(f.harness.logEntries);
    expect(logs.match(/startup reconciliation complete/g)).toHaveLength(1);
    expect(logs).not.toContain("after error");
    // The plugin keeps running: the next milestone is still checked.
    f.rows.push(...requests(10, 11));
    await f.emit(20);
    expect(f.update).toHaveBeenCalledTimes(1);
  });

  it("removes orphaned hidden helpers on startup and leaves active, new and other threads", async () => {
    const helper = (id: string, extra: Record<string, unknown> = {}) =>
      makeThreadResponse({ id, originPluginId: "auto-title", visibility: "hidden", title: "Auto Title helper", ...extra });
    const stop = vi.fn(async () => ({}) as never);
    const remove = vi.fn(async () => ({}) as never);
    activeHelpers.add("active");
    const f = await fixture(requests(9), null, {
      list: async () => [thread, helper("orphan"), helper("active"), helper("visible", { visibility: "visible" }), helper("starting", { createdAt: Date.now() - 59_000 }),
        helper("renamed", { title: "Something else" }), helper("deleted", { deletedAt: 1 }), helper("foreign", { originPluginId: "other" })] as never,
      stop, delete: remove,
    });
    await f.reconcile();
    expect(stop).toHaveBeenCalledExactlyOnceWith({ threadId: "orphan" });
    expect(remove).toHaveBeenCalledExactlyOnceWith({ threadId: "orphan", childThreadsConfirmed: true });
    expect(JSON.stringify(f.harness.logEntries)).toContain("removed orphaned provider helper orphan");
  });

  it("records a service title on a message between milestones, so it outlives its receipt", async () => {
    const f = await fixture(requests(1));
    await f.reconcile();
    f.rename(await f.service());
    f.rows.push(request(2));
    await f.emit(2);
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ sequence: 2, title: { lastMachineTitle: "Check the title", protected: false } });
    await f.bb.storage.kv.set("service-titles:v1", []);
    f.rows.push(...requests(8, 3));
    completion.mockResolvedValueOnce('{"verdict":"replace","title":"Solar charging system"}');
    await f.emit(10);
    expect(JSON.parse(completion.mock.lastCall![0])).toMatchObject({ title: "Check the title", force: false });
    expect(f.update).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id, title: "Solar charging system" });
  });

  it("records a service title on reconciliation without a new message, and protects a hand rename", async () => {
    const f = await fixture(requests(1));
    await f.reconcile();
    f.rename(await f.service());
    await f.reconcile();
    expect(await f.bb.storage.kv.get(key)).toEqual({ sequence: 1, count: 1, milestone: 0, interval: 10, titlePolicy: 3, title: { lastMachineTitle: "Check the title", protected: false } });
    f.rename("A hand title");
    await f.reconcile();
    expect(await f.bb.storage.kv.get(key)).toMatchObject({ title: { lastMachineTitle: "Check the title", protected: true, protectedAt: expect.any(Number) } });
    expect(f.update).not.toHaveBeenCalled();
  });

  it("adopts a service title written during the model call instead of protecting it", async () => {
    const f = await fixture(requests(9));
    await f.reconcile();
    completion.mockImplementationOnce(async () => {
      f.rename(await f.service());
      return '{"verdict":"replace","title":"Solar charging system"}';
    });
    f.rows.push(request(10));
    await f.emit(10);
    expect(f.update).not.toHaveBeenCalled();
    const stored = await f.bb.storage.kv.get(key) as { title: Record<string, unknown> };
    expect(stored.title).toEqual({ lastMachineTitle: "Check the title", protected: false });
    // The thread is not locked out: the next milestone can replace the title.
    f.rows.push(...requests(10, 11));
    completion.mockResolvedValueOnce('{"verdict":"replace","title":"Solar charging system"}');
    await f.emit(20);
    expect(f.update).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id, title: "Solar charging system" });
  });

  it("registers a status check with the title service", async () => {
    const f = await fixture();
    expect(await f.harness.registrations.aiServiceRegistrations[0]!.status!()).toEqual({ ready: true });
  });

  it("stops a CLI retitle when its signal aborts, without writing a title", async () => {
    const f = await fixture(requests(9));
    const controller = new AbortController();
    completion.mockImplementationOnce(async () => { controller.abort(); return replacement; });
    expect((await f.retitle(controller.signal)).exitCode).not.toBe(0);
    expect(f.update).not.toHaveBeenCalled();
    expect((await f.retitle(controller.signal)).exitCode).not.toBe(0);
    expect(completion).toHaveBeenCalledTimes(1);
    expect((await f.retitle()).exitCode).toBe(0);
    expect(f.update).toHaveBeenCalledTimes(1);
  });

  it("bounds the context while retaining the opening, middle and recent messages", () => {
    const context = createTitleContext();
    for (const row of requests(1000)) for (const text of titleMessages(row)) context.add(text);
    const payload = JSON.parse(context.payload("Title", false)!);
    const indexes = payload.messages.map((message: { message: number }) => message.message);
    expect(indexes).toHaveLength(new Set(indexes).size);
    expect(indexes.length).toBeLessThanOrEqual(32);
    expect(indexes[0]).toBe(1);
    expect(indexes.slice(-12)).toEqual(Array.from({ length: 12 }, (_, i) => 989 + i));
    expect(indexes.some((index: number) => index > 400 && index < 600)).toBe(true);
    expect(titleMessages(request(1, { input: [
      { type: "text", text: "private", visibility: "agent-only" },
      { type: "text", text: "a".repeat(2000) },
    ] }))).toEqual(["a".repeat(320)]);
  });

  it("only imports public SDK modules", async () => {
    const result = await experimental_scanPublicSdkOnly(process.cwd(), { allow: [/^vitest$/, /^react$/, /^@testing-library\/react$/] });
    expect(result.violations).toEqual([]);
    expect(result.privateDependencies).toEqual([]);
  });
});

describe("Auto Title settings", () => {
  const SECRET = "sk-test-secret-value";
  const cloud = { id: "cloud", name: "BB Cloud", status: { ready: true } };
  function sources(list: Array<{ id: string; name: string; status: { ready: boolean; message?: string } }>) {
    const routes = vi.mocked(createRoutes).mock.results.at(-1)!.value as ReturnType<typeof createRoutes>;
    const choices = vi.spyOn(routes, "choices").mockResolvedValue(list);
    cleanup.push(async () => choices.mockRestore());
    return choices;
  }

  it("registers no host settings form, so BB shows only the plugin sections", async () => {
    const define = vi.fn();
    const f = await fixture([], null, {}, { prepare: (bb) => { bb.settings.define = define; } });
    expect(define).not.toHaveBeenCalled();
    expect(await f.rpc("settings.get")).toEqual({ modelSource: "automatic", customUrl: "", customModel: "", customApiKeySet: false, interval: 10, choices: [] });
  });

  it("migrates every earlier setting once, and reads the host database only on the first start", async () => {
    const legacyDbPath = legacyDatabase({ modelSource: '"plugin:local-ai"', customUrl: '"http://localhost:11434/v1/chat/completions"', customModel: '"tiny"', interval: "25" });
    const f = await fixture([], null, {}, { legacyDbPath });
    const set = vi.spyOn(f.bb.storage.kv, "set");
    // Concurrent first reads share one migration.
    const results = await Promise.all([f.rpc("settings.get"), f.rpc("sources.list"), serverSettings(), f.cli("interval")]);
    expect(set.mock.calls.filter(([name]) => name === SETTINGS_KEY)).toHaveLength(1);
    expect(results[0]).toMatchObject({ modelSource: "plugin:local-ai", customUrl: "http://localhost:11434/v1/chat/completions", customModel: "tiny", interval: 25, customApiKeySet: false });
    expect(results[1]).toMatchObject({ selected: "plugin:local-ai" });
    expect(results[3]).toMatchObject({ exitCode: 0, stdout: "Interval: 25 human messages\n" });
    // A later change in the host table is never read again.
    const legacy = new DatabaseSync(legacyDbPath);
    legacy.exec("UPDATE plugin_settings SET value = '99' WHERE plugin_id = 'auto-title' AND key = 'interval'");
    legacy.close();
    await f.reload();
    expect(await f.rpc("settings.get")).toMatchObject({ interval: 25 });
  });

  it("keeps edits to migrated settings and the private key across reload", async () => {
    const f = await fixture([], null, {}, { legacyDbPath: legacyDatabase({ interval: "25", customModel: '"old"' }) });
    expect(await f.rpc("settings.get")).toMatchObject({ interval: 25, customModel: "old" });
    sources([{ id: "custom", name: "Custom endpoint", status: { ready: true } }]);
    const values = { modelSource: "custom", customUrl: "https://api.example.com/v1/chat/completions", customModel: "tiny", interval: 15 };
    await f.rpc("settings.update", { ...values, customApiKey: SECRET });
    await f.reload();
    const snapshot = await f.rpc("settings.get");
    expect(snapshot).toMatchObject({ ...values, customApiKeySet: true });
    expect(snapshot).not.toHaveProperty("customApiKey");
    expect(await f.bb.storage.kv.get(SETTINGS_KEY)).toEqual(values);
    expect(await serverSettings()).toMatchObject({ ...values, customApiKey: SECRET });
    expect(statSync(secretFile(f.bb)).mode & 0o777).toBe(0o600);
    expect(await f.cli("interval")).toMatchObject({ stdout: "Interval: 15 human messages\n" });
  });

  it("falls back to the default for each invalid earlier value and keeps the valid ones", async () => {
    const f = await fixture([], null, {}, {
      legacyDbPath: legacyDatabase({ modelSource: '"not a source"', customUrl: '"ftp://files.example.com"', customModel: "{not json", interval: "0", unknown: '"ignored"' }),
    });
    expect(await f.bb.storage.kv.get(SETTINGS_KEY)).toBeUndefined();
    expect(await f.rpc("settings.get")).toMatchObject({ modelSource: "automatic", customUrl: "", customModel: "", interval: 10 });
    expect(await f.bb.storage.kv.get(SETTINGS_KEY)).toEqual({ modelSource: "automatic", customUrl: "", customModel: "", interval: 10 });

    const mixed = await fixture([], null, {}, { legacyDbPath: legacyDatabase({ modelSource: '"cloud"', customModel: "42", interval: "500" }) });
    // An interval above the new limit keeps the largest value the limit allows.
    expect(await mixed.rpc("settings.get")).toMatchObject({ modelSource: "cloud", customModel: "", interval: 100 });
  });

  it("starts with the defaults when the host database is missing, empty or unreadable", async () => {
    const missing = await fixture();
    expect(await missing.rpc("settings.get")).toMatchObject({ modelSource: "automatic", interval: 10, customApiKeySet: false });
    expect(await missing.bb.storage.kv.get(SETTINGS_KEY)).toEqual({ modelSource: "automatic", customUrl: "", customModel: "", interval: 10 });

    const empty = await fixture([], null, {}, { legacyDbPath: legacyDatabase({}) });
    expect(await empty.rpc("settings.get")).toMatchObject({ modelSource: "automatic", interval: 10 });

    const broken = noLegacyDatabase();
    writeFileSync(broken, "this is not a database");
    const unreadable = await fixture([], null, {}, { legacyDbPath: broken });
    expect(await unreadable.rpc("settings.get")).toMatchObject({ modelSource: "automatic", interval: 10 });
    // Nothing is saved, so the next start can try again.
    expect(await unreadable.bb.storage.kv.get(SETTINGS_KEY)).toBeUndefined();
    expect(JSON.stringify(unreadable.harness.logEntries)).toContain("could not read its earlier settings");
  });

  it("writes the API key to a private server file, replaces and clears it, and never returns it", async () => {
    const f = await fixture();
    sources([{ id: "custom", name: "Custom endpoint", status: { ready: true } }]);
    const file = secretFile(f.bb);
    const outputs: unknown[] = [];
    const call = async (method: string, input: unknown = null) => { const output = await f.rpc(method, input); outputs.push(output); return output; };

    expect(await call("settings.update", { customUrl: " https://llm.example.com/v1/chat/completions ", customModel: " small-model ", customApiKey: SECRET }))
      .toEqual({ modelSource: "automatic", customUrl: "https://llm.example.com/v1/chat/completions", customModel: "small-model", customApiKeySet: true, interval: 10,
        choices: [{ id: "custom", name: "Custom endpoint", status: { ready: true } }] });
    expect(readFileSync(file, "utf8")).toBe(SECRET);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o077).toBe(0);
    expect(readdirSync(path.dirname(file))).toEqual(["customApiKey"]);
    expect((await serverSettings()).customApiKey).toBe(SECRET);

    // An update without the key leaves it as it is.
    expect(await call("settings.update", { customModel: "other-model" })).toMatchObject({ customModel: "other-model", customApiKeySet: true });
    expect(readFileSync(file, "utf8")).toBe(SECRET);

    await call("settings.update", { customApiKey: `${SECRET}-2` });
    expect(readFileSync(file, "utf8")).toBe(`${SECRET}-2`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // A file changed on disk is read fresh: no value is held in memory.
    writeFileSync(file, "rotated-outside");
    expect((await serverSettings()).customApiKey).toBe("rotated-outside");

    expect(await call("settings.update", { customApiKey: null })).toMatchObject({ customApiKeySet: false });
    expect(readdirSync(path.dirname(file))).toEqual([]);
    expect((await serverSettings()).customApiKey).toBeUndefined();
    await call("settings.update", { customApiKey: SECRET });
    expect(await call("settings.update", { customApiKey: "" })).toMatchObject({ customApiKeySet: false });
    expect(readdirSync(path.dirname(file))).toEqual([]);
    // Clearing a key that is not there is not an error.
    expect(await call("settings.update", { customApiKey: null })).toMatchObject({ customApiKeySet: false });

    await call("settings.update", { customApiKey: SECRET });
    outputs.push(await call("settings.get"), await call("sources.list"), await f.cli("sources"), await f.cli("interval"));
    const kv = await Promise.all((await f.bb.storage.kv.list()).map(async (name) => [name, await f.bb.storage.kv.get(name)]));
    const tables = f.bb.storage.database().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    for (const visible of [outputs, kv, tables, f.harness.logEntries]) {
      expect(JSON.stringify(visible)).not.toContain(SECRET);
      expect(JSON.stringify(visible)).not.toContain("customApiKey\"");
    }
  });

  it("validates a settings update before it writes any part of it", async () => {
    const f = await fixture();
    sources([cloud]);
    const before = await f.rpc("settings.get");
    for (const [input, message] of [
      [{ modelSource: "plugin:missing", interval: 20 }, "Unknown model source; refresh the list of sources"],
      [{ customUrl: "http://llm.example.com/v1", customApiKey: SECRET }, "Enter an HTTPS chat completions URL"],
      [{ customUrl: "https://user:pass@llm.example.com/v1", customModel: "m" }, "Enter an HTTPS chat completions URL"],
    ] as const) {
      await expect(f.rpc("settings.update", input)).rejects.toThrow(message);
    }
    for (const interval of [0, 101, 1.5, -3, "10"]) await expect(f.rpc("settings.update", { interval, customModel: "m" })).rejects.toThrow();
    await expect(f.rpc("settings.update", { modelSource: "anything goes" })).rejects.toThrow();
    expect(await f.rpc("settings.get")).toEqual(before);
    expect((await serverSettings()).customApiKey).toBeUndefined();

    expect(await f.rpc("settings.update", { modelSource: "cloud", interval: 100, customUrl: "" })).toMatchObject({ modelSource: "cloud", interval: 100, customUrl: "", choices: [cloud] });
    expect(await f.rpc("sources.list")).toEqual({ selected: "cloud", choices: [cloud] });
  });

  it("keeps both fields when two updates run at the same time", async () => {
    const f = await fixture();
    await Promise.all([f.rpc("settings.update", { interval: 7 }), f.rpc("settings.update", { customModel: "small-model" }), f.cli("source", "automatic").catch(() => {})]);
    expect(await f.bb.storage.kv.get(SETTINGS_KEY)).toEqual({ modelSource: "automatic", customUrl: "", customModel: "small-model", interval: 7 });
  });

  it("shows and sets the interval from the CLI, and refuses a value outside 1 to 100", async () => {
    const f = await fixture();
    expect(await f.cli("interval")).toMatchObject({ exitCode: 0, stdout: "Interval: 10 human messages\n" });
    expect(await f.cli("interval", "3")).toMatchObject({ exitCode: 0, stdout: "Interval: 3 human messages\n" });
    expect(await f.cli("interval", "100")).toMatchObject({ exitCode: 0, stdout: "Interval: 100 human messages\n" });
    for (const value of ["0", "101", "1.5", "-2", "ten", "1e1", ""]) {
      const result = await f.cli("interval", value);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Enter a whole number from 1 to 100");
    }
    expect(await f.cli("interval")).toMatchObject({ stdout: "Interval: 100 human messages\n" });
    expect(await f.rpc("settings.get")).toMatchObject({ interval: 100 });
    // The other commands answer as before.
    sources([cloud]);
    expect(await f.cli("sources")).toMatchObject({ exitCode: 0, stdout: "  cloud — BB Cloud\n" });
    expect(await f.cli("source", "cloud")).toMatchObject({ exitCode: 0, stdout: "Model source: cloud\n" });
    expect(await f.cli("sources")).toMatchObject({ stdout: "* cloud — BB Cloud\n" });
  });

  it("works without a key file when the plugin database is not a file", async () => {
    const host = createFakePluginHost({ pluginId: "auto-title" });
    cleanup.push(() => host.harness.lifecycle.dispose());
    const bb = { pluginId: "auto-title", log: host.bb.log, storage: { kv: host.bb.storage.kv, database: () => ({ name: ":memory:" }) } } as unknown as BbPluginApi;
    const store = createSettingsStore(bb);
    expect(await store.get()).toEqual({ modelSource: "automatic", customUrl: "", customModel: "", interval: 10 });
    expect(await store.hasCustomApiKey()).toBe(false);
    await store.update({ interval: 4, customApiKey: null });
    expect(await store.getPublic()).toEqual({ modelSource: "automatic", customUrl: "", customModel: "", interval: 4, customApiKeySet: false });
    await expect(store.update({ customApiKey: SECRET })).rejects.toThrow("data directory is not available");
  });
});
