import { experimental_PluginRpcCallError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { endpoint } from "./endpoint";
import { z } from "zod";
import { parseDecision, SYSTEM } from "./model";

const CHAT = "chat.complete";
const MODELS = "models.list";
const CLOUD_PLUGIN = "bb-ai";
const COMPLETION = z.object({ text: z.string() });
const CUSTOM_REPLY = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1) });
const CLOUD_RPC = { pluginId: "bb-account", method: "bb-account.v1.fetch" };
const ACCOUNT_STATUS_RPC = { pluginId: "bb-account", method: "bb-account.v1.status" };
const ACCOUNT_STATUS = z.object({ state: z.string() });
const CLOUD_OVERVIEW = z.object({ enabled: z.boolean(), status: z.object({ ready: z.boolean(), message: z.string().optional() }) });
const CLOUD_READY_TTL = 30_000;
// BB's shared Personal project: a helper there mounts no project checkout.
const PERSONAL_PROJECT = "proj_personal";
const INVENTORY_TTL = 10_000;
const STATUS_TIMEOUT = 1_500;
const CLEANUP_TIMEOUT = 2_000;
const CATALOG = z.object({ models: z.array(z.object({ id: z.string().min(1), deprecated: z.boolean().optional(), reasoning: z.object({ supported: z.boolean(), canDisable: z.boolean() }).optional() })) });
export const helperTitle = "Auto Title helper";
export type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
export type ModelSettings = { modelSource: string; customUrl: string; customModel: string; customApiKey?: string };

export { endpoint };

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

const timedOut = (error: unknown) => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
// The only messages that reach the log as written: this plugin made all of them.
const SAFE_REASONS = new Set(["Custom completion failed", "Custom completion returned an invalid response", "Custom model is not configured",
  "Cloud completion failed", "No fast chat model", "Expected replacement", "Invalid title verdict", "Helper did not complete",
  "Provider helper could not start", "No host available for an isolated provider helper",
  "Provider does not offer an automatic helper permission mode", "No model available on the thread provider"]);

/**
 * A short reason for the log: no model output, prompt, or remote payload. An
 * error from another plugin or a remote service becomes a fixed category,
 * because its message is untrusted text.
 */
function reason(error: unknown): string {
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "invalid response";
  if (timedOut(error)) return "timed out";
  if (error instanceof experimental_PluginRpcCallError) return "plugin error";
  if (error instanceof Error && (SAFE_REASONS.has(error.message) || /^Custom completion failed \(HTTP \d{3}\)$/.test(error.message))) return error.message;
  return "plugin error";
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
  let cloudReadyAt: number | undefined;

  // A title check reuses a recent result for as long as BB caches service
  // status; the picker and the CLI always ask again.
  async function inventory(signal: AbortSignal, fresh = false) {
    if (!fresh && cached && Date.now() - cached.at < INVENTORY_TTL) return cached.value;
    const value = await discover(signal);
    // A view that failed or timed out is partial: keep it out of the cache.
    if (value.viewOk && (value.cloud || value.discovered.length)) cached = { at: Date.now(), value };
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
    return { cloud, discovered, viewOk: view !== null };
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
    // A thread without an environment runs on a server-placed provider, which needs no host.
    const hostId = environmentId === null ? null : (await bounded(signal, () => environments.get({ environmentId, signal }))).hostId;
    if (environmentId !== null && !hostId) throw new Error("No host available for an isolated provider helper");
    const [catalog, available] = await bounded(signal, () => Promise.all([
      hostId ? providers.models({ hostId, providerId: thread.providerId, signal }) : providers.models({ providerId: thread.providerId, signal }),
      hostId ? providers.list({ hostId, signal }) : providers.list({ signal }),
    ]));
    const provider = available.find((candidate) => candidate.id === thread.providerId && candidate.available &&
      (hostId !== null || (candidate as { placement?: unknown }).placement === "server"));
    if (!hostId && !provider) throw new Error("No host available for an isolated provider helper");
    // The Personal project keeps the helper out of the thread's project checkout.
    const environment = hostId ? { type: "host" as const, hostId, workspace: { type: "personal" as const } } : { type: "project-default" as const };
    const modes = provider?.capabilities.permissionModes ?? [];
    // Automatic uses "auto" when offered, or "full" when it is the provider's only mode at or above "auto" and the host allows it.
    const ceiling: string = catalog.permissionCeiling;
    const automaticMode = modes.includes("auto") && (ceiling === "auto" || ceiling === "full") ? "auto"
      : modes.includes("full") && ceiling === "full" ? "full" : null;
    const permissionMode = explicit
      ? (modes.includes("auto") ? "auto" : modes.includes("accept-edits") ? "accept-edits" : modes.includes("full") ? "full" : null)
      : automaticMode;
    if (!permissionMode) throw new Error("Provider does not offer an automatic helper permission mode");
    const helperPermissionMode = permissionMode;
    // Prefer a small model, then use any other model the provider offers to threads.
    const models = catalog.models;
    if (!models.length) throw new Error("No model available on the thread provider");
    const SMALL = /(?:^|[-./])(?:haiku|mini|flash|nano|small)(?:[-./]|$)/i;
    const isSmall = (model: (typeof models)[number]) => SMALL.test(model.model ?? model.id) || SMALL.test(model.id);
    const hasNone = (model: (typeof models)[number]) => model.supportedReasoningEfforts?.some((effort) => effort.reasoningEffort === "none") ?? false;
    // Keep catalog order except for the default model and small models that can turn reasoning off.
    const small = models.filter(isSmall).sort((a, b) => Number(hasNone(b)) - Number(hasNone(a)));
    const others = models.filter((model) => !isSmall(model)).sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    const candidates = [...small, ...others];
    // Ask only for a reasoning level the provider lists.
    const levels = provider?.reasoningLevels?.map((level) => level.id) ?? [];
    async function runHelper(model: string, reasoningLevel: string | undefined) {
      // No workspace or parent notifications; the explicit title bypasses BB's title service.
      const spawning = threads.spawn({ projectId: PERSONAL_PROJECT, environment,
        providerId: thread.providerId, model, ...(reasoningLevel ? { reasoningLevel } : {}), permissionMode: helperPermissionMode, origin: "plugin", originPluginId: pluginId,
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
          // An archived helper, or one that waits for an answer, can never finish.
          // The SDK 0.6.157 types do not list `hasPendingInteraction` on this DTO; BB 0.52 sends it.
          const waiting = (current as { hasPendingInteraction?: boolean }).hasPendingInteraction === true;
          if (current.status === "error" || current.deletedAt != null || current.archivedAt != null || waiting) throw new Error("Helper did not complete");
          if (current.status === "idle") {
            const result = await bounded(signal, () => threads.output({ threadId: child.id, signal }));
            const output = result.output ?? "";
            try { parseDecision(output); } catch { throw new Error("Invalid title verdict"); }
            return output;
          }
          await sleep(300, signal);
        }
      } finally { await removeHelper(child.id); }
    }
    let lastError: unknown;
    for (const candidate of candidates) {
      // Ask only for a reasoning level the provider lists for this model.
      const wantsNone = hasNone(candidate);
      const reasoningLevel = levels.length === 0 ? (wantsNone ? "none" : "low")
        : wantsNone && levels.includes("none") ? "none" : levels.includes("low") ? "low" : levels[0];
      signal.throwIfAborted();
      try {
        return await runHelper(candidate.model ?? candidate.id, reasoningLevel);
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error("No model available on the thread provider");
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
    if (source.startsWith("plugin:")) return chats(source.slice("plugin:".length)) ? { ready: true } : { ready: false, message: "Selected plugin route is not available" };
    if (source === "automatic" && methods.some((method) => chats(method.pluginId))) return { ready: true };
    // BB Cloud now decides. A discoverable fetch RPC is not enough: the
    // account must be signed in and Cloud AI must be on.
    const cloud = methods.some((method) => method.pluginId === CLOUD_RPC.pluginId && method.method === CLOUD_RPC.method) && await cloudReady(signal);
    if (source === "cloud") return cloud ? { ready: true } : { ready: false, message: "BB Cloud is not available" };
    return cloud ? { ready: true } : { ready: false, message: "No fast title route available" };
  }

  /**
   * Whether BB Cloud can serve a title. The account status is local state.
   * The `bb-ai` overview never reads `system.aiServices`; it answers at once
   * when Cloud AI is off, and fetches remote usage when it is on.
   */
  async function cloudReady(signal: AbortSignal): Promise<boolean> {
    try {
      const account = await bounded(signal, () => plugins.callRpc({ ...ACCOUNT_STATUS_RPC, input: null, outputSchema: ACCOUNT_STATUS, signal }));
      if (account.state !== "signed-in") return false;
    } catch { return false; }
    if (cloudReadyAt !== undefined && Date.now() - cloudReadyAt < CLOUD_READY_TTL) return true;
    try {
      const overview = await bounded(signal, () => plugins.callRpc({ pluginId: CLOUD_PLUGIN, method: "overview", input: null, outputSchema: CLOUD_OVERVIEW, signal }));
      const ready = overview.enabled && overview.status.ready;
      // Only a ready result is cached, so turning Cloud AI on shows at once.
      cloudReadyAt = ready ? Date.now() : undefined;
      return ready;
    } catch (error) {
      // Signed in, and only the remote usage read was slow: Cloud AI is on.
      return timedOut(error);
    }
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
      const decision = await attempt("custom", (budget) => customCompletion(settings, prompt, budget), thread ? 8_000 : auto ? 2_000 : 5_000);
      if (decision) return decision;
    }
    if (auto || source === "cloud" || source.startsWith("plugin:")) {
      const { cloud, discovered } = await inventory(AbortSignal.any([signal, AbortSignal.timeout(thread ? 3_000 : 2_500)]));
      // Each upstream timeout equals the local budget, so no request outlives its abort.
      const cloudTimeout = thread ? 5_000 : auto ? 3_500 : 5_500;
      const pluginTimeout = thread ? 9_000 : 5_000;
      if ((auto || source === "cloud") && cloud?.status.ready) {
        const decision = await attempt("cloud", async (budget) => {
          const result = await plugins.callRpc({ ...CLOUD_RPC, signal: budget,
            input: { target: "api", method: "POST", path: "/api/ai/v1/complete", body: { prompt }, timeoutMs: cloudTimeout },
            outputSchema: z.object({ status: z.number(), body: z.unknown() }) });
          if (result.status !== 200) throw new Error("Cloud completion failed");
          return COMPLETION.parse(result.body).text;
        }, cloudTimeout);
        if (decision) return decision;
      }
      for (const route of discovered) {
        if (!(auto || source === route.id) || !route.status.ready) continue;
        const decision = await attempt(route.id, async (budget) => {
          const list = await plugins.callRpc({ pluginId: route.pluginId, method: MODELS, input: { scope: "fast_chat" }, outputSchema: CATALOG, signal: budget });
          const model = list.models.find((m) => !m.deprecated && (!m.reasoning?.supported || m.reasoning.canDisable)) ?? list.models.find((m) => !m.deprecated);
          if (!model) throw new Error("No fast chat model");
          const result = await plugins.callRpc({ pluginId: route.pluginId, method: CHAT, signal: budget,
            input: { model: model.id, scope: "fast_chat", prompt, maxTokens: 384, ...(model.reasoning?.canDisable ? { reasoningEffort: "none" } : {}), timeoutMs: pluginTimeout }, outputSchema: COMPLETION });
          return result.text;
        }, pluginTimeout);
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
