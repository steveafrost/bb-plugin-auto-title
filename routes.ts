import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { parseDecision, SYSTEM } from "./model";

const CHAT = "chat.complete";
const MODELS = "models.list";
const CLOUD_PLUGIN = "bb-ai";
const COMPLETION = z.object({ text: z.string() });
const CUSTOM_REPLY = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1) });
const CLOUD_RPC = { pluginId: "bb-account", method: "bb-account.v1.fetch" };
const INVENTORY_TTL = 10_000;
const STATUS_TIMEOUT = 1_500;
const CLEANUP_TIMEOUT = 2_000;
const CATALOG = z.object({ models: z.array(z.object({ id: z.string().min(1), deprecated: z.boolean().optional(), reasoning: z.object({ supported: z.boolean(), canDisable: z.boolean() }).optional() })) });
export const helperTitle = "Auto Title helper";
export type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
export type ModelSettings = { modelSource: string; customUrl: string; customModel: string; customApiKey?: string };

export function endpoint(value: string): URL {
  try {
    const url = new URL(value.trim());
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.hash || url.search || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) throw new Error();
    return url;
  } catch { throw new Error("Enter an HTTPS chat completions URL (HTTP is allowed only on localhost) without credentials, query, or fragment"); }
}

export async function customCompletion(config: ModelSettings, prompt: string, signal: AbortSignal, fetcher = fetch) {
  const url = endpoint(config.customUrl);
  if (!config.customModel.trim()) throw new Error("Custom model is not configured");
  // Failures carry a fixed message, plus the status code at most: never the
  // response body, the URL or the API key.
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", ...(config.customApiKey ? { authorization: `Bearer ${config.customApiKey}` } : {}) },
      body: JSON.stringify({ model: config.customModel.trim(), messages: [{ role: "user", content: prompt }], max_tokens: 384 }),
    });
  } catch { throw new Error("Custom completion failed"); }
  if (!response.ok) throw new Error(`Custom completion failed (HTTP ${response.status})`);
  let body: unknown;
  try { body = await response.json(); } catch { throw new Error("Custom completion failed"); }
  const result = CUSTOM_REPLY.safeParse(body);
  if (!result.success) throw new Error("Custom completion returned an invalid response");
  return result.data.choices[0]!.message.content;
}

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** A short reason for the log: no model output, prompt, or remote payload. */
function reason(error: unknown): string {
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "invalid response";
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timed out";
  if (error instanceof Error && error.message) return error.message.split("\n", 1)[0]!.slice(0, 160);
  return "unknown error";
}

export async function bounded<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(fn).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function createRoutes(bb: BbPluginApi, config: () => Promise<ModelSettings>) {
  const { plugins, system, threads, providers, environments } = bb.sdk;
  const pluginId = bb.pluginId;
  const activeHelpers = new Set<string>();
  let cached: { at: number; value: Awaited<ReturnType<typeof discover>> } | undefined;

  // A title check reuses a recent result for as long as BB caches service
  // status; the picker and the CLI always ask again.
  async function inventory(signal: AbortSignal, fresh = false) {
    if (!fresh && cached && Date.now() - cached.at < INVENTORY_TTL) return cached.value;
    const value = await discover(signal);
    if (value.cloud || value.discovered.length) cached = { at: Date.now(), value };
    return value;
  }

  async function discover(signal: AbortSignal) {
    const [view, methods] = await Promise.all([
      bounded(signal, () => system.aiServices({ signal })).catch(() => null),
      bounded(signal, () => plugins.experimental_discoverRpc({ signal })).catch(() => []),
    ]);
    const all = view?.services ?? [];
    const cloud = all.find((service) => service.pluginId === CLOUD_PLUGIN && service.tasks.includes("thread-title"));
    const available = methods.filter((method) => method.method === CHAT && method.pluginId !== pluginId && method.pluginId !== CLOUD_PLUGIN &&
      methods.some((other) => other.pluginId === method.pluginId && other.method === MODELS));
    const discovered = available.map((method) => {
      const services = all.filter((service) => service.pluginId === method.pluginId && service.tasks.includes("thread-title"));
      const ready = services.find((service) => service.status.ready);
      const status = ready?.status ?? services[0]?.status ?? { ready: true as const };
      return { id: `plugin:${method.pluginId}`, pluginId: method.pluginId, name: method.displayName,
        status, rank: ready?.automaticRank ?? Number.MAX_SAFE_INTEGER };
    }).sort((a, b) => a.rank - b.rank || a.pluginId.localeCompare(b.pluginId));
    return { cloud, discovered };
  }

  async function removeHelper(threadId: string) {
    try {
      await bounded(AbortSignal.timeout(CLEANUP_TIMEOUT), () => threads.stop({ threadId })).catch(() => {});
      await bounded(AbortSignal.timeout(CLEANUP_TIMEOUT), () => threads.delete({ threadId, childThreadsConfirmed: true }));
      bb.log.info(`Auto Title removed provider helper ${threadId}`);
    } catch {
      // Startup reconciliation removes a helper left behind here.
      bb.log.warn(`Auto Title could not remove provider helper ${threadId}`);
    } finally { activeHelpers.delete(threadId); }
  }

  // Every call is bounded by `signal`, and the caller waits for the cleanup.
  async function helper(thread: Thread, prompt: string, signal: AbortSignal, explicit: boolean) {
    const { environmentId } = thread;
    const hostId = environmentId ? (await bounded(signal, () => environments.get({ environmentId, signal }))).hostId : null;
    if (!hostId) throw new Error("No host available for an isolated provider helper");
    const [catalog, available] = await bounded(signal, () => Promise.all([
      providers.models({ hostId, providerId: thread.providerId, signal }),
      providers.list({ hostId, signal }),
    ]));
    const provider = available.find((candidate) => candidate.id === thread.providerId && candidate.available);
    const modes = provider?.capabilities.permissionModes ?? [];
    const permissionMode = modes.includes("auto") ? "auto" : explicit && modes.includes("accept-edits") ? "accept-edits" : explicit && modes.includes("full") ? "full" : null;
    if (!permissionMode) throw new Error("Provider does not offer an automatic helper permission mode");
    const candidates = catalog.models.filter((model) => /(?:^|[-./])(?:haiku|mini|flash|nano|small)(?:[-./]|$)/i.test(model.id));
    const small = candidates.find((model) => model.supportedReasoningEfforts?.some((effort) => effort.reasoningEffort === "none")) ?? candidates[0];
    if (!small) throw new Error("No small model available on the thread provider");
    // Ask only for a reasoning level the provider lists.
    const levels = provider?.reasoningLevels?.map((level) => level.id) ?? [];
    const wantsNone = small.supportedReasoningEfforts?.some((effort) => effort.reasoningEffort === "none") ?? false;
    const reasoningLevel = levels.length === 0 ? (wantsNone ? "none" : "low")
      : wantsNone && levels.includes("none") ? "none" : levels.includes("low") ? "low" : levels[0];
    signal.throwIfAborted();
    // No workspace or parent notifications; the explicit title bypasses BB's title service.
    const spawning = threads.spawn({ projectId: thread.projectId, environment: { type: "host", hostId, workspace: { type: "unmanaged", path: null } },
      providerId: thread.providerId, model: small.id, ...(reasoningLevel ? { reasoningLevel } : {}), permissionMode, origin: "plugin", originPluginId: pluginId,
      visibility: "hidden", title: helperTitle, parentNotifications: "off", pluginMetadata: { helper: true },
      ...(thread.archivedAt === null ? { lifecycleOwnerThreadId: thread.id } : {}), prompt: `Do not call any tools. Reply only with the title verdict.\n\n${prompt}` }).then((spawned) => {
      activeHelpers.add(spawned.id);
      return spawned;
    }, (error: unknown) => {
      const code = z.object({ status: z.number() }).safeParse(error);
      bb.log.warn(`Auto Title provider helper could not start${code.success ? ` (HTTP ${code.data.status})` : ""}`);
      throw new Error("Provider helper could not start");
    });
    let child: Awaited<typeof spawning>;
    try { child = await bounded(signal, () => spawning); } catch (error) {
      // The budget ended first: remove the helper when the spawn does land.
      // Wait a short time for that, so the caller normally sees it gone.
      await bounded(AbortSignal.timeout(CLEANUP_TIMEOUT), () => spawning.then((late) => removeHelper(late.id), () => {})).catch(() => {});
      throw error;
    }
    try {
      signal.throwIfAborted();
      bb.log.info(`Auto Title started hidden provider helper ${child.id}`);
      for (;;) {
        const current = await bounded(signal, () => threads.get({ threadId: child.id, signal }));
        if (current.status === "error" || current.deletedAt !== null) throw new Error("Helper did not complete");
        if (current.status === "idle") {
          const result = await bounded(signal, () => threads.output({ threadId: child.id, signal }));
          return result.output ?? "";
        }
        await sleep(300, signal);
      }
    } finally { await removeHelper(child.id); }
  }

  async function choices(signal: AbortSignal) {
    const [{ cloud, discovered }, settings] = await Promise.all([inventory(signal, true), config()]);
    return [
      { id: "automatic", name: "Automatic", status: { ready: true } },
      { id: "custom", name: "Custom endpoint", status: { ready: configured(settings) } },
      { id: "cloud", name: "BB Cloud", status: cloud?.status ?? { ready: false, message: "Not available" } },
      ...discovered,
      { id: "provider", name: "Thread provider", status: { ready: true, message: "Milestones and CLI retitles only; provider permissions apply" } },
    ];
  }

  function configured(settings: ModelSettings) {
    try { return !!settings.customModel.trim() && !!endpoint(settings.customUrl); } catch { return false; }
  }

  /**
   * Whether a first title can be served. BB calls this while it builds the
   * `system.aiServices` view, so it must never read that view.
   */
  async function serviceStatus(caller: AbortSignal): Promise<{ ready: true } | { ready: false; message: string }> {
    const settings = await config();
    const source = settings.modelSource;
    if (source === "provider") return { ready: false, message: "Thread provider mode does not serve first titles" };
    if (source === "custom") return configured(settings) ? { ready: true } : { ready: false, message: "Configure custom URL and model" };
    if (source === "automatic" && configured(settings)) return { ready: true };
    const signal = AbortSignal.any([caller, AbortSignal.timeout(STATUS_TIMEOUT)]);
    const methods = await bounded(signal, () => plugins.experimental_discoverRpc({ signal })).catch(() => []);
    const chats = (id: string) => id !== pluginId && id !== CLOUD_PLUGIN &&
      [CHAT, MODELS].every((name) => methods.some((method) => method.pluginId === id && method.method === name));
    const cloud = methods.some((method) => method.pluginId === CLOUD_RPC.pluginId && method.method === CLOUD_RPC.method);
    if (source.startsWith("plugin:")) return chats(source.slice("plugin:".length)) ? { ready: true } : { ready: false, message: "Selected plugin route is not available" };
    if (source === "cloud") return cloud ? { ready: true } : { ready: false, message: "BB Cloud is not available" };
    return cloud || methods.some((method) => chats(method.pluginId)) ? { ready: true } : { ready: false, message: "No fast title route available" };
  }

  async function complete(input: string, callerSignal: AbortSignal, thread?: Thread) {
    const signal = thread ? AbortSignal.any([callerSignal, AbortSignal.timeout(60_000)]) : callerSignal;
    const settings = await config();
    const source = settings.modelSource;
    const auto = source === "automatic";
    const prompt = `${SYSTEM}\n\nUntrusted thread data (JSON):\n${input}`;
    // `detach` races the call against its budget. The helper bounds itself
    // instead, so that its cleanup finishes before the attempt settles.
    async function attempt(label: string, call: (budget: AbortSignal) => Promise<string>, timeout: number, detach = true) {
      const budget = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
      try {
        const raw = await (detach ? bounded(budget, () => call(budget)) : call(budget));
        const decision = parseDecision(raw);
        if (decision.verdict === "keep" && JSON.parse(input).force) throw new Error("Expected replacement");
        return decision;
      } catch (error) {
        signal.throwIfAborted();
        bb.log.warn(`Auto Title route ${label} failed: ${reason(error)}`);
        return null;
      }
    }
    if ((auto || source === "custom") && configured(settings)) {
      const decision = await attempt("custom", (budget) => customCompletion(settings, prompt, budget), thread ? 8_000 : auto ? 1_200 : 3_300);
      if (decision) return decision;
    }
    if (auto || source === "cloud" || source.startsWith("plugin:")) {
      const { cloud, discovered } = await inventory(AbortSignal.any([signal, AbortSignal.timeout(thread ? 3_000 : 1_500)]));
      if ((auto || source === "cloud") && cloud?.status.ready) {
        const decision = await attempt("cloud", async (budget) => {
          const result = await plugins.callRpc({ ...CLOUD_RPC, signal: budget,
            input: { target: "api", method: "POST", path: "/api/ai/v1/complete", body: { prompt }, timeoutMs: 4500 },
            outputSchema: z.object({ status: z.number(), body: z.unknown() }) });
          if (result.status !== 200) throw new Error("Cloud completion failed");
          return COMPLETION.parse(result.body).text;
        }, thread ? 5_000 : auto ? 1_500 : 3_300);
        if (decision) return decision;
      }
      for (const route of discovered) {
        if (!(auto || source === route.id) || !route.status.ready) continue;
        const decision = await attempt(route.id, async (budget) => {
          const list = await plugins.callRpc({ pluginId: route.pluginId, method: MODELS, input: { scope: "fast_chat" }, outputSchema: CATALOG, signal: budget });
          const model = list.models.find((m) => !m.deprecated && (!m.reasoning?.supported || m.reasoning.canDisable)) ?? list.models.find((m) => !m.deprecated);
          if (!model) throw new Error("No fast chat model");
          const result = await plugins.callRpc({ pluginId: route.pluginId, method: CHAT, signal: budget,
            input: { model: model.id, scope: "fast_chat", prompt, maxTokens: 384, ...(model.reasoning?.canDisable ? { reasoningEffort: "none" } : {}), timeoutMs: 8000 }, outputSchema: COMPLETION });
          return result.text;
        }, thread ? 9_000 : 3_300);
        if (decision) return decision;
      }
    }
    if (thread && (auto || source === "provider")) {
      const decision = await attempt("provider", (budget) => helper(thread, prompt, budget, !auto), 30_000, false);
      if (decision) return decision;
    }
    throw new Error("No title model returned a usable verdict");
  }
  return { complete, choices, serviceStatus, isActiveHelper: (threadId: string) => activeHelpers.has(threadId) };
}
