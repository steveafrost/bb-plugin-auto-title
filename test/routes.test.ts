import { experimental_PluginRpcCallError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { parseDecision } from "../model";
import { createRoutes, customCompletion, endpoint, type ModelSettings } from "../routes";
import { createTitleService } from "../title-service";

const replace = '{"verdict":"replace","title":"A new goal"}';
const signal = () => new AbortController().signal;
const input = '{"title":"Old title","force":true,"messages":["A new goal"]}';
const target = makeThreadResponse({ id: "target", environmentId: "environment" });
afterEach(() => vi.unstubAllGlobals());

function fixture(settings: Partial<ModelSettings> = {}) {
  const calls: string[] = [];
  const service = (pluginId: string, rank: number, ready = true) => ({ pluginId, id: pluginId, tasks: ["thread-title"], automaticRank: rank, status: { ready } });
  const aiServices = vi.fn(async () => ({ services: [service("bb-ai", 0), service("auto-title", 1), service("not-ready", 2, false), service("faster", 3), service("slower", 4)] }));
  const plugins = ["slower", "auto-title", "faster", "not-ready"];
  const cloud = { account: { state: "signed-in" } as unknown, overview: { enabled: true, status: { ready: true } } as unknown };
  const callRpc = vi.fn(async ({ pluginId, method }: { pluginId: string; method: string; input?: unknown; signal?: AbortSignal }): Promise<unknown> => {
    calls.push(`${pluginId}/${method}`);
    if (method === "bb-account.v1.status") return cloud.account;
    if (pluginId === "bb-ai" && method === "overview") return cloud.overview;
    if (pluginId === "bb-account") return { status: 200, body: { text: replace } };
    if (method === "models.list") return { models: [{ id: "tiny" }] };
    return { text: replace };
  });
  const spawn = vi.fn(async (_args: unknown) => { calls.push("provider"); return { id: "helper" }; });
  const stop = vi.fn(async (_args: unknown) => {});
  const remove = vi.fn(async (_args: unknown) => {});
  const discover = vi.fn(async (_args?: { signal?: AbortSignal }) => plugins.flatMap((pluginId) => ["chat.complete", "models.list"].map((method) => ({ pluginId, method, displayName: pluginId }))));
  const provider: Record<string, unknown> = { id: target.providerId, available: true, capabilities: { permissionModes: ["full"] } };
  const models: Record<string, unknown>[] = [{ id: "large" }, { id: "test-mini" }];
  const get = vi.fn(async (_args: unknown): Promise<Record<string, unknown>> => ({ status: "idle", deletedAt: null, archivedAt: null, hasPendingInteraction: false }));
  const output = vi.fn(async (_args: unknown) => ({ output: replace }));
  const catalog = { models, permissionCeiling: "full" };
  const listProviders = vi.fn(async (_args: unknown) => [provider]);
  const listModels = vi.fn(async (_args: unknown) => catalog);
  const sdk = {
    plugins: { experimental_discoverRpc: discover, callRpc },
    system: { aiServices }, environments: { get: async () => ({ hostId: "host" }) }, providers: { list: listProviders, models: listModels },
    threads: { spawn, stop, delete: remove, get, output },
  };
  const warn = vi.fn<(message: string) => void>();
  const api = { pluginId: "auto-title", sdk, storage: { kv: {} }, log: { info: vi.fn(), warn } } as unknown as BbPluginApi;
  const current = { modelSource: "automatic", customUrl: "", customModel: "", ...settings };
  const routes = createRoutes(api, async () => current);
  return { routes, calls, callRpc, cloud, catalog, listProviders, listModels, spawn, stop, remove, discover, aiServices, provider, models, get, output, warn, api, settings: current };
}

it("tries custom, Cloud, and ranked ready plugins in order, skipping self and failures", async () => {
  const f = fixture({ customUrl: "https://example.com/v1/chat/completions", customModel: "tiny" });
  vi.stubGlobal("fetch", vi.fn(async () => { f.calls.push("custom"); throw new Error("unreachable"); }));
  f.callRpc.mockImplementation(async ({ pluginId, method }) => {
    f.calls.push(`${pluginId}/${method}`);
    if (pluginId === "bb-account") return { status: 503, body: { text: "" } };
    if (method === "models.list") return { models: [{ id: "model" }] };
    return { text: pluginId === "faster" ? "bad verdict" : replace };
  });
  expect(await f.routes.complete(input, signal(), target)).toMatchObject({ verdict: "replace" });
  expect(f.calls).toEqual(["custom", "bb-account/bb-account.v1.fetch", "faster/models.list", "faster/chat.complete", "slower/models.list", "slower/chat.complete"]);
  expect((await f.routes.choices(signal())).map(({ id }) => id)).not.toContain("plugin:auto-title");
  expect(f.spawn).not.toHaveBeenCalled();
});

it("does not call self even if selected directly and does not fall through a pinned route", async () => {
  const f = fixture({ modelSource: "plugin:auto-title" });
  await expect(f.routes.complete(input, signal(), target)).rejects.toThrow("No title model");
  expect(f.calls).toEqual([]);
  const pinned = fixture({ modelSource: "plugin:faster" });
  expect(await pinned.routes.complete(input, signal())).toMatchObject({ verdict: "replace" });
  expect(pinned.calls).toEqual(["faster/models.list", "faster/chat.complete"]);
});

it("uses an explicitly selected Cloud route without changing BB's selection", async () => {
  const f = fixture({ modelSource: "cloud" });
  expect(await f.routes.complete(input, signal())).toMatchObject({ verdict: "replace" });
  expect(f.calls).toEqual(["bb-account/bb-account.v1.fetch"]);
});

it("does not start a helper on first-title calls; otherwise isolates and removes it", async () => {
  const f = fixture({ modelSource: "provider" });
  await expect(f.routes.complete(input, signal())).rejects.toThrow("No title model");
  expect(f.spawn).not.toHaveBeenCalled();
  expect(await f.routes.complete(input, signal(), target)).toMatchObject({ verdict: "replace" });
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ model: "large", originPluginId: "auto-title", visibility: "hidden", title: "Auto Title helper", parentNotifications: "off", pluginMetadata: { helper: true } }));
  expect(f.stop).toHaveBeenCalledWith({ threadId: "helper" });
  expect(f.remove).toHaveBeenCalledWith({ threadId: "helper", childThreadsConfirmed: true });
});

it("uses full permissions for an Automatic helper when the provider offers no automatic mode", async () => {
  const f = fixture();
  f.callRpc.mockRejectedValue(new Error("Fast sources unavailable"));
  expect(await f.routes.complete(input, signal(), target)).toMatchObject({ verdict: "replace" });
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "full" }));
});

it("validates custom URLs and never includes API keys or remote error bodies in failures", async () => {
  expect(endpoint("http://localhost:8012/v1/chat/completions").hostname).toBe("localhost");
  for (const url of ["http://example.com/", "https://user:fake-key@example.com", "https://example.com/?key=fake-key", "file:///tmp/x"]) expect(() => endpoint(url)).toThrow(/^Enter an HTTPS/);
  const config = { modelSource: "custom", customUrl: "https://example.com/v1/chat/completions", customApiKey: "fake-key", customModel: "tiny" };
  const respond = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: replace } }] })));
  expect(await customCompletion(config, input, signal(), respond)).toBe(replace);
  expect(respond).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: "error", headers: expect.objectContaining({ authorization: "Bearer fake-key" }) }));
  await expect(customCompletion(config, input, signal(), async () => { throw new Error("leaked fake-key"); })).rejects.toThrow(/^Custom completion failed$/);
});

it("accepts one wrapped verdict but not multiple objects or loose prose", () => {
  expect(parseDecision(`Result:\n\`\`\`json\n${replace}\n\`\`\``)).toMatchObject({ verdict: "replace" });
  expect(parseDecision('{"verdict":"keep","title":"Current title"}')).toEqual({ verdict: "keep", title: null });
  for (const raw of ["Looks fine", `${replace}\n${replace}`, '{"verdict":"replace"}', '{"verdict":"replace","title":""}']) expect(() => parseDecision(raw)).toThrow();
});

it("keeps the custom status code but no response body, URL, or API key, and logs each failed route once", async () => {
  const config = { modelSource: "custom", customUrl: "https://example.com/v1/chat/completions", customApiKey: "fake-key", customModel: "tiny" };
  const refused = async () => new Response("remote body fake-key", { status: 429 });
  await expect(customCompletion(config, input, signal(), refused)).rejects.toThrow(/^Custom completion failed \(HTTP 429\)$/);
  await expect(customCompletion(config, input, signal(), async () => new Response("not json"))).rejects.toThrow(/^Custom completion failed$/);
  await expect(customCompletion(config, input, signal(), async () => new Response('{"choices":[]}'))).rejects.toThrow(/^Custom completion returned an invalid response$/);
  const f = fixture(config);
  vi.stubGlobal("fetch", vi.fn(refused));
  await expect(f.routes.complete(input, signal())).rejects.toThrow("No title model");
  expect(f.warn.mock.calls).toEqual([["Auto Title route custom failed: Custom completion failed (HTTP 429)"]]);
  const auto = fixture();
  auto.callRpc.mockImplementation(async ({ pluginId, method }) => {
    if (pluginId === "bb-account") return { status: 500, body: { text: "remote body" } };
    if (method === "models.list") return { models: [{ id: "model" }] };
    return { text: pluginId === "faster" ? '{"verdict": remote body}' : replace };
  });
  expect(await auto.routes.complete(input, signal())).toMatchObject({ verdict: "replace" });
  expect(auto.warn.mock.calls).toEqual([["Auto Title route cloud failed: Cloud completion failed"], ["Auto Title route plugin:faster failed: invalid response"]]);
  const aborted = fixture({ modelSource: "cloud" });
  const controller = new AbortController();
  aborted.callRpc.mockImplementation(async () => { controller.abort(); throw new Error("stopped"); });
  await expect(aborted.routes.complete(input, controller.signal)).rejects.toBeDefined();
  expect(aborted.warn).not.toHaveBeenCalled();
});

it("asks the helper only for a reasoning level its provider lists", async () => {
  const level = async (levels: string[] | undefined, efforts?: string[]) => {
    const f = fixture({ modelSource: "provider" });
    if (levels) f.provider.reasoningLevels = levels.map((id) => ({ id, label: id }));
    if (efforts) f.models[0]!.supportedReasoningEfforts = efforts.map((reasoningEffort) => ({ reasoningEffort }));
    await f.routes.complete(input, signal(), target);
    return (f.spawn.mock.lastCall![0] as { reasoningLevel?: string }).reasoningLevel;
  };
  expect(await level(undefined)).toBe("low");
  expect(await level(undefined, ["none"])).toBe("none");
  expect(await level(["none", "low"], ["none"])).toBe("none");
  expect(await level(["low", "high"], ["none"])).toBe("low");
  expect(await level(["none", "low"])).toBe("low");
  expect(await level(["medium"], ["none"])).toBe("medium");
});

it("passes its signal to RPC discovery and reuses the result for ten seconds, except for the picker", async () => {
  const f = fixture({ modelSource: "cloud" });
  const now = vi.spyOn(Date, "now");
  try {
    now.mockReturnValue(1_000_000);
    await f.routes.complete(input, signal());
    expect(f.discover).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
    await f.routes.complete(input, signal());
    expect(f.aiServices).toHaveBeenCalledTimes(1);
    await f.routes.choices(signal());
    expect(f.aiServices).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_009_999);
    await f.routes.complete(input, signal());
    expect(f.aiServices).toHaveBeenCalledTimes(2);
    now.mockReturnValue(1_010_000);
    await f.routes.complete(input, signal());
    expect(f.aiServices).toHaveBeenCalledTimes(3);
    expect(f.discover).toHaveBeenCalledTimes(3);
  } finally { now.mockRestore(); }
});

it("does not cache an empty inventory", async () => {
  const f = fixture({ modelSource: "cloud" });
  f.aiServices.mockRejectedValueOnce(new Error("not ready yet"));
  f.discover.mockRejectedValueOnce(new Error("not ready yet"));
  await expect(f.routes.complete(input, signal())).rejects.toThrow("No title model");
  expect(await f.routes.complete(input, signal())).toMatchObject({ verdict: "replace" });
});

it("waits for the helper to be stopped and deleted when the caller aborts, without finishing the poll delay", async () => {
  const f = fixture({ modelSource: "provider" });
  const active: boolean[] = [];
  f.get.mockImplementation(async () => { active.push(f.routes.isActiveHelper("helper")); return { status: "active", deletedAt: null, archivedAt: null }; });
  f.stop.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));
  const controller = new AbortController();
  const started = Date.now();
  const run = f.routes.complete(input, controller.signal, target);
  setTimeout(() => controller.abort(), 20);
  await expect(run).rejects.toBeDefined();
  expect(Date.now() - started).toBeLessThan(250);
  expect(active).toEqual([true]);
  expect(f.stop).toHaveBeenCalledExactlyOnceWith({ threadId: "helper" });
  expect(f.remove).toHaveBeenCalledExactlyOnceWith({ threadId: "helper", childThreadsConfirmed: true });
  expect(f.routes.isActiveHelper("helper")).toBe(false);
});

it("removes a helper whose spawn lands after the caller aborted, and one that fails", async () => {
  const f = fixture({ modelSource: "provider" });
  const controller = new AbortController();
  f.spawn.mockImplementationOnce(async () => { controller.abort(); return { id: "late" }; });
  await expect(f.routes.complete(input, controller.signal, target)).rejects.toBeDefined();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.remove).toHaveBeenCalledExactlyOnceWith({ threadId: "late", childThreadsConfirmed: true });
  expect(f.routes.isActiveHelper("late")).toBe(false);
  f.models.splice(0, f.models.length, { id: "test-mini" });
  f.get.mockResolvedValueOnce({ status: "error", deletedAt: null, archivedAt: null });
  await expect(f.routes.complete(input, signal(), target)).rejects.toThrow("No title model");
  expect(f.remove).toHaveBeenLastCalledWith({ threadId: "helper", childThreadsConfirmed: true });
  expect(f.warn).toHaveBeenLastCalledWith("Auto Title route provider failed: Helper did not complete");
});

it("reports first-title readiness from settings, RPC discovery and the BB account, never from the AI services view", async () => {
  const status = (f: ReturnType<typeof fixture>) =>
    createTitleService(f.api, signal(), f.routes.complete, () => f.routes.serviceStatus(signal())).declaration.status!();
  const none = async () => [];
  const cloudOnly = async () => [{ pluginId: "bb-account", method: "bb-account.v1.fetch", displayName: "BB account" }];
  const custom = { customUrl: "https://example.com/v1/chat/completions", customModel: "tiny" };
  const cases: [Partial<ModelSettings>, (() => Promise<unknown[]>) | null, unknown][] = [
    [{ modelSource: "provider" }, null, { ready: false, message: "Thread provider mode does not serve first titles" }],
    [{ modelSource: "custom" }, null, { ready: false, message: "Configure custom URL and model" }],
    [{ modelSource: "custom", ...custom }, null, { ready: true }],
    [{ modelSource: "plugin:faster" }, null, { ready: true }],
    [{ modelSource: "plugin:missing" }, null, { ready: false, message: "Selected plugin route is not available" }],
    [{ modelSource: "plugin:auto-title" }, null, { ready: false, message: "Selected plugin route is not available" }],
    [{ modelSource: "cloud" }, null, { ready: false, message: "BB Cloud is not available" }],
    [{ modelSource: "cloud" }, cloudOnly, { ready: true }],
    [{}, null, { ready: true }],
    [{}, cloudOnly, { ready: true }],
    [{}, none, { ready: false, message: "No fast title route available" }],
    [{}, async () => { throw new Error("discovery failed"); }, { ready: false, message: "No fast title route available" }],
    [custom, none, { ready: true }],
  ];
  for (const [settings, discover, expected] of cases) {
    const f = fixture(settings);
    if (discover) f.discover.mockImplementation(discover as never);
    expect(await status(f), JSON.stringify(settings)).toEqual(expected);
    expect(f.aiServices).not.toHaveBeenCalled();
    // Only a BB Cloud decision asks the account and bb-ai, and it never spends a completion.
    expect(f.calls, JSON.stringify(settings)).toEqual(discover === cloudOnly ? ["bb-account/bb-account.v1.status", "bb-ai/overview"] : []);
  }
  const f = fixture({ modelSource: "cloud" });
  await status(f);
  expect(f.discover).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
});

const cloudRpc = async () => [{ pluginId: "bb-account", method: "bb-account.v1.fetch", displayName: "BB account" }];
const timeout = () => Object.assign(new Error("slow"), { name: "TimeoutError" });

it("does not report BB Cloud ready when signed out, when Cloud AI is off, or when bb-ai is unavailable", async () => {
  for (const source of ["cloud", "automatic"]) {
    const message = source === "cloud" ? "BB Cloud is not available" : "No fast title route available";
    const signedOut = fixture({ modelSource: source });
    signedOut.discover.mockImplementation(cloudRpc as never);
    signedOut.cloud.account = { state: "signed-out" };
    expect(await signedOut.routes.serviceStatus(signal())).toEqual({ ready: false, message });
    expect(signedOut.calls).toEqual(["bb-account/bb-account.v1.status"]);

    const off = fixture({ modelSource: source });
    off.discover.mockImplementation(cloudRpc as never);
    off.cloud.overview = { enabled: false, status: { ready: false, message: "Cloud AI is off" } };
    expect(await off.routes.serviceStatus(signal())).toEqual({ ready: false, message });
    // A not-ready answer is not cached: turning Cloud AI on shows at the next check.
    off.cloud.overview = { enabled: true, status: { ready: true } };
    expect(await off.routes.serviceStatus(signal())).toEqual({ ready: true });

    const unavailable = fixture({ modelSource: source });
    unavailable.discover.mockImplementation(cloudRpc as never);
    unavailable.callRpc.mockImplementation(async ({ method }) => {
      if (method === "bb-account.v1.status") return { state: "signed-in" };
      throw new experimental_PluginRpcCallError({ code: "unknown_method", message: "bb-ai is disabled" });
    });
    expect(await unavailable.routes.serviceStatus(signal())).toEqual({ ready: false, message });

    const noAccount = fixture({ modelSource: source });
    noAccount.discover.mockImplementation(cloudRpc as never);
    noAccount.callRpc.mockRejectedValue(new Error("bb-account failed"));
    expect(await noAccount.routes.serviceStatus(signal())).toEqual({ ready: false, message });
  }
});

it("treats a slow bb-ai overview as ready when signed in, and reuses a ready overview for thirty seconds", async () => {
  const slow = fixture({ modelSource: "cloud" });
  slow.discover.mockImplementation(cloudRpc as never);
  slow.callRpc.mockImplementation(async ({ method }) => {
    if (method === "bb-account.v1.status") return { state: "signed-in" };
    throw timeout();
  });
  expect(await slow.routes.serviceStatus(signal())).toEqual({ ready: true });

  const f = fixture({ modelSource: "cloud" });
  f.discover.mockImplementation(cloudRpc as never);
  const now = vi.spyOn(Date, "now");
  const overviews = () => f.calls.filter((call) => call === "bb-ai/overview").length;
  try {
    now.mockReturnValue(1_000_000);
    await f.routes.serviceStatus(signal());
    now.mockReturnValue(1_029_999);
    expect(await f.routes.serviceStatus(signal())).toEqual({ ready: true });
    expect(overviews()).toBe(1);
    // The account is asked every time, so a sign-out shows at once.
    f.cloud.account = { state: "signed-out" };
    expect(await f.routes.serviceStatus(signal())).toMatchObject({ ready: false });
    f.cloud.account = { state: "signed-in" };
    now.mockReturnValue(1_030_000);
    await f.routes.serviceStatus(signal());
    expect(overviews()).toBe(2);
  } finally { now.mockRestore(); }
});

it("reports Automatic ready from a discovered plugin route without asking BB Cloud", async () => {
  const f = fixture();
  f.discover.mockImplementation(async () => [...await cloudRpc(), ...["chat.complete", "models.list"].map((method) => ({ pluginId: "faster", method, displayName: "faster" }))]);
  f.cloud.account = { state: "signed-out" };
  expect(await f.routes.serviceStatus(signal())).toEqual({ ready: true });
  expect(f.calls).toEqual([]);
});

it("starts a host helper in the Personal project with a personal workspace, owned by the open thread", async () => {
  const f = fixture({ modelSource: "provider" });
  await f.routes.complete(input, signal(), target);
  const spawned = f.spawn.mock.lastCall![0] as Record<string, unknown>;
  expect(spawned).toMatchObject({ projectId: "proj_personal", environment: { type: "host", hostId: "host", workspace: { type: "personal" } }, lifecycleOwnerThreadId: "target" });
  expect(f.listModels).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host" }));
  const archived = fixture({ modelSource: "provider" });
  await archived.routes.complete(input, signal(), makeThreadResponse({ id: "target", environmentId: "environment", archivedAt: 1 }));
  expect(archived.spawn.mock.lastCall![0]).not.toHaveProperty("lifecycleOwnerThreadId");
});

it("starts a helper for a thread without an environment only on a server-placed provider", async () => {
  const hostless = makeThreadResponse({ id: "target", environmentId: null });
  const none = fixture({ modelSource: "provider" });
  await expect(none.routes.complete(input, signal(), hostless)).rejects.toThrow("No title model");
  expect(none.spawn).not.toHaveBeenCalled();
  expect(none.warn).toHaveBeenLastCalledWith("Auto Title route provider failed: No host available for an isolated provider helper");

  const f = fixture({ modelSource: "provider" });
  f.provider.placement = "server";
  expect(await f.routes.complete(input, signal(), hostless)).toMatchObject({ verdict: "replace" });
  expect(f.spawn.mock.lastCall![0]).toMatchObject({ projectId: "proj_personal", environment: { type: "project-default" }, permissionMode: "full" });
  expect(f.listProviders.mock.lastCall![0]).not.toHaveProperty("hostId");
  expect(f.listModels.mock.lastCall![0]).not.toHaveProperty("hostId");

  // Automatic runs a server-placed provider with full permissions when the host allows full.
  const auto = fixture();
  auto.provider.placement = "server";
  auto.callRpc.mockRejectedValue(new Error("Fast sources unavailable"));
  expect(await auto.routes.complete(input, signal(), hostless)).toMatchObject({ verdict: "replace" });
  expect(auto.spawn.mock.lastCall![0]).toMatchObject({ permissionMode: "full" });
});

it("uses full for an Automatic helper when the provider offers only full and the host allows full", async () => {
  const run = async (ceiling: string) => {
    const f = fixture();
    (f.provider.capabilities as { permissionModes: string[] }).permissionModes = ["full"];
    f.catalog.permissionCeiling = ceiling;
    f.callRpc.mockRejectedValue(new Error("Fast sources unavailable"));
    await f.routes.complete(input, signal(), target).catch(() => {});
    return (f.spawn.mock.lastCall?.[0] as { permissionMode?: string } | undefined)?.permissionMode;
  };
  expect(await run("full")).toBe("full");
  expect(await run("auto")).toBeUndefined();
  expect(await run("accept-edits")).toBeUndefined();
});

it("starts an Automatic helper only in auto mode, and not when the host clamps that mode", async () => {
  const run = async (ceiling: string, source = "automatic") => {
    const f = fixture({ modelSource: source });
    (f.provider.capabilities as { permissionModes: string[] }).permissionModes = ["auto", "accept-edits", "full"];
    f.catalog.permissionCeiling = ceiling;
    if (source === "automatic") f.callRpc.mockRejectedValue(new Error("Fast sources unavailable"));
    await f.routes.complete(input, signal(), target).catch(() => {});
    return (f.spawn.mock.lastCall?.[0] as { permissionMode?: string } | undefined)?.permissionMode;
  };
  expect(await run("full")).toBe("auto");
  expect(await run("auto")).toBe("auto");
  for (const clamped of ["accept-edits", "workspace-write", "readonly"]) expect(await run(clamped), clamped).toBeUndefined();
  expect(await run("accept-edits", "provider")).toBe("auto");
});

it("uses the first listed thread model and accepts a keep verdict with its title", async () => {
  const f = fixture({ modelSource: "provider" });
  f.models.splice(0, f.models.length, { id: "large", model: "vendor/large" }, { id: "opaque-1", model: "vendor/tiny-haiku" });
  f.output.mockResolvedValue({ output: '{"verdict":"keep","title":"Current title"}' });
  expect(await f.routes.complete('{"title":"Current title","force":false,"messages":["same goal"]}', signal(), target)).toEqual({ verdict: "keep", title: null });
  expect(f.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "vendor/large" }));
});

it("tries the next listed thread model when a helper fails", async () => {
  const f = fixture({ modelSource: "provider" });
  f.models.splice(0, f.models.length, { id: "large", model: "vendor/large" }, { id: "opaque-1", model: "vendor/mini" });
  f.spawn.mockImplementation(async (args) => ({ id: `helper-${(args as { model: string }).model}` }));
  f.get.mockImplementation(async (args) => (args as { threadId: string }).threadId === "helper-vendor/large"
    ? { status: "error", deletedAt: null, archivedAt: null }
    : { status: "idle", deletedAt: null, archivedAt: null });
  expect(await f.routes.complete(input, signal(), target)).toMatchObject({ verdict: "replace" });
  expect(f.spawn.mock.calls.map(([args]) => (args as { model: string }).model)).toEqual(["vendor/large", "vendor/mini"]);
  expect(f.remove).toHaveBeenCalledTimes(2);
});

it("tries the next listed thread model when a forced retitle gets a keep verdict", async () => {
  const f = fixture({ modelSource: "provider" });
  f.models.splice(0, f.models.length, { id: "large", model: "vendor/large" }, { id: "opaque-1", model: "vendor/mini" });
  f.spawn.mockImplementation(async (args) => ({ id: `helper-${(args as { model: string }).model}` }));
  f.output.mockImplementation(async (args) => (args as { threadId: string }).threadId === "helper-vendor/large"
    ? { output: '{"verdict":"keep","title":"Old title"}' }
    : { output: replace });
  expect(await f.routes.complete(input, signal(), target)).toMatchObject({ verdict: "replace" });
  expect(f.spawn.mock.calls.map(([args]) => (args as { model: string }).model)).toEqual(["vendor/large", "vendor/mini"]);
});

it("tries the next listed thread model when a helper returns an invalid verdict", async () => {
  const f = fixture({ modelSource: "provider" });
  f.models.splice(0, f.models.length, { id: "large", model: "vendor/large" }, { id: "opaque-1", model: "vendor/mini" });
  f.spawn.mockImplementation(async (args) => ({ id: `helper-${(args as { model: string }).model}` }));
  f.output.mockImplementation(async (args) => (args as { threadId: string }).threadId === "helper-vendor/large"
    ? { output: "not a verdict" }
    : { output: replace });
  expect(await f.routes.complete(input, signal(), target)).toMatchObject({ verdict: "replace" });
  expect(f.spawn.mock.calls.map(([args]) => (args as { model: string }).model)).toEqual(["vendor/large", "vendor/mini"]);
});

it("fails when the thread provider lists no model", async () => {
  const f = fixture({ modelSource: "provider" });
  f.models.length = 0;
  await expect(f.routes.complete(input, signal(), target)).rejects.toThrow("No title model");
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.warn).toHaveBeenLastCalledWith("Auto Title route provider failed: No model available on the thread provider");
});

it("stops the helper at once when it is archived or waits for an answer", async () => {
  for (const state of [{ archivedAt: 1 }, { hasPendingInteraction: true }]) {
    const f = fixture({ modelSource: "provider" });
    f.models.splice(0, f.models.length, { id: "test-mini" });
    f.get.mockResolvedValue({ status: "active", deletedAt: null, archivedAt: null, hasPendingInteraction: false, ...state });
    await expect(f.routes.complete(input, signal(), target)).rejects.toThrow("No title model");
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.remove).toHaveBeenCalledExactlyOnceWith({ threadId: "helper", childThreadsConfirmed: true });
    expect(f.warn).toHaveBeenLastCalledWith("Auto Title route provider failed: Helper did not complete");
  }
});

it("logs a fixed category, never the message of another plugin's error", async () => {
  const f = fixture({ modelSource: "plugin:faster" });
  f.callRpc.mockRejectedValueOnce(new experimental_PluginRpcCallError({ code: "handler_error", message: "secret remote text" }));
  await expect(f.routes.complete(input, signal())).rejects.toThrow("No title model");
  f.callRpc.mockRejectedValueOnce(new Error("another secret\nwith a second line"));
  await expect(f.routes.complete(input, signal())).rejects.toThrow("No title model");
  f.callRpc.mockRejectedValueOnce(timeout());
  await expect(f.routes.complete(input, signal())).rejects.toThrow("No title model");
  expect(f.warn.mock.calls).toEqual([["Auto Title route plugin:faster failed: plugin error"], ["Auto Title route plugin:faster failed: plugin error"], ["Auto Title route plugin:faster failed: timed out"]]);
});

it("does not cache an inventory whose AI services view failed", async () => {
  const f = fixture({ modelSource: "cloud" });
  f.aiServices.mockRejectedValueOnce(new Error("view timed out"));
  // RPC discovery answered, so the partial result lists plugin routes but no Cloud.
  await expect(f.routes.complete(input, signal())).rejects.toThrow("No title model");
  expect(await f.routes.complete(input, signal())).toMatchObject({ verdict: "replace" });
  expect(f.aiServices).toHaveBeenCalledTimes(2);
});

it("gives each upstream call the timeout of its local budget", async () => {
  const sent = async (settings: Partial<ModelSettings>, thread?: typeof target) => {
    const f = fixture(settings);
    await f.routes.complete(input, signal(), thread);
    const call = f.callRpc.mock.calls.map(([args]) => args).find(({ method }) => method === "bb-account.v1.fetch" || method === "chat.complete")!;
    return (call.input as { timeoutMs: number }).timeoutMs;
  };
  expect(await sent({ modelSource: "automatic" })).toBe(3_500);
  expect(await sent({ modelSource: "cloud" })).toBe(5_500);
  expect(await sent({ modelSource: "cloud" }, target)).toBe(5_000);
  expect(await sent({ modelSource: "plugin:faster" })).toBe(5_000);
  expect(await sent({ modelSource: "plugin:faster" }, target)).toBe(9_000);
});
