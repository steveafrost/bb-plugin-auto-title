import type { BbPluginApi } from "@get-bb/plugin-sdk";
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
  const callRpc = vi.fn(async ({ pluginId, method }: { pluginId: string; method: string }) => {
    calls.push(`${pluginId}/${method}`);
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
  const get = vi.fn(async (_args: unknown) => ({ status: "idle", deletedAt: null }));
  const sdk = {
    plugins: { experimental_discoverRpc: discover, callRpc },
    system: { aiServices }, environments: { get: async () => ({ hostId: "host" }) }, providers: { list: async () => [provider], models: async () => ({ models }) },
    threads: { spawn, stop, delete: remove, get, output: async () => ({ output: replace }) },
  };
  const warn = vi.fn<(message: string) => void>();
  const api = { pluginId: "auto-title", sdk, storage: { kv: {} }, log: { info: vi.fn(), warn } } as unknown as BbPluginApi;
  const current = { modelSource: "automatic", customUrl: "", customModel: "", ...settings };
  const routes = createRoutes(api, async () => current);
  return { routes, calls, callRpc, spawn, stop, remove, discover, aiServices, provider, models, get, warn, api, settings: current };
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
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ model: "test-mini", originPluginId: "auto-title", visibility: "hidden", title: "Auto Title helper", parentNotifications: "off", pluginMetadata: { helper: true } }));
  expect(f.stop).toHaveBeenCalledWith({ threadId: "helper" });
  expect(f.remove).toHaveBeenCalledWith({ threadId: "helper", childThreadsConfirmed: true });
});

it("does not elevate a helper to full permissions in Automatic", async () => {
  const f = fixture();
  f.callRpc.mockRejectedValue(new Error("Fast sources unavailable"));
  await expect(f.routes.complete(input, signal(), target)).rejects.toThrow("No title model");
  expect(f.spawn).not.toHaveBeenCalled();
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
    if (efforts) f.models[1]!.supportedReasoningEfforts = efforts.map((reasoningEffort) => ({ reasoningEffort }));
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
  f.get.mockImplementation(async () => { active.push(f.routes.isActiveHelper("helper")); return { status: "active", deletedAt: null }; });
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
  f.get.mockResolvedValueOnce({ status: "error", deletedAt: null });
  await expect(f.routes.complete(input, signal(), target)).rejects.toThrow("No title model");
  expect(f.remove).toHaveBeenLastCalledWith({ threadId: "helper", childThreadsConfirmed: true });
  expect(f.warn).toHaveBeenLastCalledWith("Auto Title route provider failed: Helper did not complete");
});

it("reports first-title readiness from settings and RPC discovery, never from the AI services view", async () => {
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
    expect(f.callRpc).not.toHaveBeenCalled();
  }
  const f = fixture({ modelSource: "cloud" });
  await status(f);
  expect(f.discover).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
});
