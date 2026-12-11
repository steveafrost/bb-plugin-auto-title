import { cliCommand, defineCli, experimental_PluginRpcRefusal, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { checkpoint, humanMessages, intervalSchema, MAX_INTERVAL, stateSchema, type State } from "./counting";
import { bounded, createRoutes, helperTitle, type Thread } from "./routes";
import { sourceContract, type SettingsSnapshot } from "./contracts";
import { ENDPOINT_ERROR, endpoint } from "./endpoint";
import { createSettingsStore, type SettingsStoreOptions } from "./settings-store";
import { z } from "zod";
import { createTitleService } from "./title-service";
import { createTitleContext, titleMessages } from "./title-context";

const PAGE_SIZE = 100;
const THREAD_PREFIX = "thread:";
const REAP_TIMEOUT = 2_000;
// A helper younger than this may belong to a title check that is still starting.
const HELPER_GRACE = 60_000;
const INTERVAL_ERROR = `Enter a whole number from 1 to ${MAX_INTERVAL}`;

export default function plugin(bb: BbPluginApi, options: SettingsStoreOptions = {}) {
  const pluginId = bb.pluginId;
  // Settings live in plugin storage, not in bb.settings, so BB shows no host form above the plugin sections.
  const settings = createSettingsStore(bb, options);
  const controller = new AbortController();
  const { signal } = controller;
  const pending = new Map<string, Promise<unknown>>();
  // The newest sequence read for each thread whose stored record is current.
  // BB sends an event each second during a turn; this map answers most of
  // them without a storage read, and it is the cursor between writes.
  const seenSequence = new Map<string, number>();
  const kv = bb.storage.kv;
  const { threads } = bb.sdk;
  const routes = createRoutes(bb, () => settings.get());
  const titleService = createTitleService(bb, signal, routes.complete, () => routes.serviceStatus(signal));
  bb.experimental_aiServices.register(titleService.declaration);

  async function observeTitle(current: Awaited<ReturnType<typeof threads.get>>, previous?: State["title"]) {
    if (previous && !previous.protected && current.title === previous.lastMachineTitle) return previous;
    if (current.title !== null && await titleService.wrote(current.title, Math.max(current.createdAt, previous?.protectedAt ?? 0), !previous?.protected && previous?.lastMachineTitle == null)) {
      bb.log.info(`Auto Title adopted service title for ${current.id}`);
      return { lastMachineTitle: current.title, protected: false };
    }
    if (previous?.protected) return previous;
    const protectedTitle = current.title !== null || previous?.lastMachineTitle != null;
    if (previous && !protectedTitle) return previous;
    return {
      lastMachineTitle: previous?.lastMachineTitle ?? null,
      protected: protectedTitle,
      ...(protectedTitle ? { protectedAt: Date.now() } : {}),
    };
  }

  /** The plugin's lifetime, narrowed by one caller's signal when it has one. */
  function scoped(callSignal?: AbortSignal) {
    return callSignal ? AbortSignal.any([signal, callSignal]) : signal;
  }

  // One task at a time per thread. A caller whose signal aborts stops waiting
  // at once; the queue stays intact for the tasks behind it.
  function serialize<T>(threadId: string, work: () => Promise<T>, callSignal?: AbortSignal): Promise<T> {
    const task = (pending.get(threadId) ?? Promise.resolve()).catch(() => {}).then(() => {
      signal.throwIfAborted();
      callSignal?.throwIfAborted();
      return work();
    }).finally(() => {
      if (pending.get(threadId) === task) pending.delete(threadId);
    });
    pending.set(threadId, task);
    if (!callSignal) return task;
    task.catch(() => {}); // The caller may stop waiting before the task settles.
    return bounded(callSignal, () => task);
  }

  async function* requests(threadId: string, after: number, through?: number, callSignal?: AbortSignal) {
    const active = scoped(callSignal);
    for (;;) {
      const rows = await threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        afterSeq: String(after),
        ...(through === undefined ? {} : { beforeSeq: String(through + 1) }),
        limit: String(PAGE_SIZE),
        order: "asc",
        signal: active,
      });
      active.throwIfAborted();
      for (const row of rows) {
        if (row.seq <= after) continue;
        after = row.seq;
        yield row;
      }
      if (rows.length < PAGE_SIZE) return;
    }
  }

  async function checkTitle(current: Thread, state: State, force: boolean, callSignal?: AbortSignal): Promise<string | null> {
    const active = scoped(callSignal);
    const threadId = current.id;
    const key = THREAD_PREFIX + threadId;
    if (!force) {
      const title = await observeTitle(current, state.title);
      if (title !== state.title) {
        state = { ...state, title };
        await kv.set(key, state);
      }
      if (title.protected) {
        bb.log.info(`Auto Title protected changed or unattributed title for ${threadId}: milestone ${state.milestone}`);
        return null;
      }
    }

    const context = createTitleContext();
    for await (const row of requests(threadId, 0, state.sequence, callSignal)) {
      for (const text of titleMessages(row)) context.add(text);
    }
    const input = context.payload(current.title ?? current.titleFallback, force || current.title === null);
    if (!input) return null;
    const decision = await routes.complete(input, active, current);
    if (decision.verdict === "keep") {
      bb.log.info(`Auto Title kept title for ${threadId}: milestone ${state.milestone}`);
      return null;
    }

    const latest = await threads.get({ threadId, signal: active });
    active.throwIfAborted();
    if (latest.title !== current.title) {
      // Never overwrite the changed title. A hand rename becomes protected; a
      // title BB's title service wrote through this plugin is adopted.
      const title = await observeTitle(latest, state.title);
      await kv.set(key, { ...state, title });
      bb.log.info(`Auto Title skipped changed title for ${threadId} while checking fit`);
      return null;
    }
    const title = decision.title === latest.title ? latest.title : (await threads.update({ threadId, title: decision.title })).title;
    await kv.set(key, { ...state, title: { lastMachineTitle: title, protected: false } });
    bb.log.info(`Auto Title accepted replacement for ${threadId}: milestone ${state.milestone}`);
    return title;
  }

  /** `supplied` is the thread DTO of the event that started this pass; without one, the thread is read. */
  async function processThread(threadId: string, through?: number, force = false, callSignal?: AbortSignal, supplied?: Thread) {
    const active = scoped(callSignal);
    const key = THREAD_PREFIX + threadId;
    const seen = seenSequence.get(threadId);
    if (!force && through !== undefined && seen !== undefined && through <= seen) return null;
    const value = await kv.get(key);
    const previous = value === undefined ? undefined : stateSchema.parse(value);
    const migrated = previous?.titlePolicy === 3;
    if (!force && migrated && through !== undefined && through <= previous.sequence) {
      seenSequence.set(threadId, Math.max(previous.sequence, seen ?? 0));
      return null;
    }
    const current = supplied ?? await threads.get({ threadId, signal: active });
    if (current.originPluginId === pluginId) return null;
    // Events up to `seen` added no human message to the stored count.
    let sequence = Math.max(previous?.sequence ?? 0, migrated ? seen ?? 0 : 0);
    let count = previous?.count ?? 0;
    for await (const row of requests(threadId, sequence, through, callSignal)) {
      count += humanMessages(row);
      sequence = row.seq;
    }
    sequence = Math.max(sequence, through ?? 0);
    const { interval } = await settings.values();
    const { state: counts, regenerate } = checkpoint(previous, sequence, count, interval);
    // Attribute the title on every pass, so a title the service wrote is
    // recorded before its receipt expires. An unchanged title costs no read,
    // and an unknown nonempty title stays protected.
    const title = await observeTitle(current, previous?.title);
    active.throwIfAborted();
    // Write only a real change. A streaming turn moves the sequence each
    // second without a new human message; the cursor for that is in memory.
    if (!force && migrated && previous.count === counts.count && previous.milestone === counts.milestone && previous.interval === interval && title === previous.title) {
      seenSequence.set(threadId, sequence);
      return null;
    }
    const state = { ...counts, title, titlePolicy: 3 as const };
    // Claim before checking fit so failed calls and reloads don't loop.
    await kv.set(key, state);
    seenSequence.set(threadId, sequence);
    if (!force && (!regenerate || !migrated)) return null;
    return checkTitle(current, state, force, callSignal);
  }

  function catchUp(threadId: string, through?: number, callSignal?: AbortSignal, thread?: Thread) {
    // A DTO that waits behind another task for the thread can be stale when
    // its turn comes, so only a task that starts at once uses it.
    const supplied = pending.has(threadId) ? undefined : thread;
    return serialize(threadId, () => processThread(threadId, through, false, callSignal, supplied), callSignal).catch((error: unknown) => {
      if (!signal.aborted && !callSignal?.aborted) bb.log.warn(`Auto Title kept title for ${threadId} after error: ${String(error)}`);
    });
  }

  async function listSources(callSignal?: AbortSignal) {
    return routes.choices(AbortSignal.any([scoped(callSignal), AbortSignal.timeout(3000)]));
  }
  async function selectSource(source: string, callSignal?: AbortSignal) {
    if (!(await listSources(callSignal)).some(({ id }) => id === source)) throw new PluginCliError("Unknown model source; refresh the list of sources");
    await settings.update({ modelSource: source });
    return { selected: source };
  }
  async function snapshot(): Promise<SettingsSnapshot> {
    // The key itself stays on the server: only `customApiKeySet` is returned.
    const [current, choices] = await Promise.all([settings.getPublic(), listSources()]);
    return { ...current, choices };
  }
  const clientOnly = (ctx: { experimental_caller: { kind: string } }, message: string) => {
    if (ctx.experimental_caller.kind !== "client") throw new experimental_PluginRpcRefusal({ code: "forbidden", message });
  };
  const invalid = (message: string) => new experimental_PluginRpcRefusal({ code: "invalid", message });
  bb.rpc.register(sourceContract, {
    "sources.list": async () => ({ selected: (await settings.values()).modelSource, choices: await listSources() }),
    "sources.set": ({ source }, ctx) => {
      // Another plugin must not change which model reads the user's messages.
      clientOnly(ctx, "Only a BB client can change the model source");
      return selectSource(source);
    },
    "settings.get": (_input, ctx) => {
      clientOnly(ctx, "Only a BB client can read Auto Title settings");
      return snapshot();
    },
    "settings.update": async (input, ctx) => {
      // Another plugin must not point title checks at its own endpoint.
      clientOnly(ctx, "Only a BB client can change Auto Title settings");
      if (input.modelSource !== undefined && !(await listSources()).some(({ id }) => id === input.modelSource)) {
        throw invalid("Unknown model source; refresh the list of sources");
      }
      const customUrl = input.customUrl?.trim();
      if (customUrl) {
        try { endpoint(customUrl); } catch { throw invalid(ENDPOINT_ERROR); }
      }
      if (input.interval !== undefined && !intervalSchema.safeParse(input.interval).success) throw invalid(INTERVAL_ERROR);
      await settings.update({ ...input, ...(customUrl === undefined ? {} : { customUrl }) });
      return snapshot();
    },
  });

  bb.cli.register(defineCli({
    name: "auto-title",
    summary: "Check and replace BB thread titles",
    commands: {
      sources: cliCommand({
        summary: "List available model sources and readiness",
        async run(_input, ctx) {
          const { modelSource } = await settings.values();
          const choices = await listSources(ctx.signal);
          return { exitCode: 0, stdout: choices.map(({ id, name, status }) => `${id === modelSource ? "*" : " "} ${id} — ${name}${status.ready ? "" : " (not ready)"}${"message" in status && status.message ? `: ${status.message}` : ""}`).join("\n") + "\n" };
        },
      }),
      source: cliCommand({
        summary: "Select a model source from the live list",
        positionals: [{ name: "source", description: "Source id from bb auto-title sources", required: true }],
        async run(input, ctx) {
          const modelSource = input.positionals.source;
          await selectSource(modelSource, ctx.signal);
          return { exitCode: 0, stdout: `Model source: ${modelSource}\n` };
        },
      }),
      interval: cliCommand({
        summary: "Show or set how many human messages pass between title checks",
        positionals: [{ name: "count", description: `Whole number from 1 to ${MAX_INTERVAL}; omit to show the current interval`, required: false }],
        async run(input) {
          const raw = input.positionals.count;
          if (raw !== undefined) {
            const count = intervalSchema.safeParse(/^\d+$/.test(raw.trim()) ? Number(raw) : NaN);
            if (!count.success) throw new PluginCliError(INTERVAL_ERROR);
            await settings.update({ interval: count.data });
          }
          return { exitCode: 0, stdout: `Interval: ${(await settings.values()).interval} human messages\n` };
        },
      }),
      retitle: cliCommand({
        summary: "Replace a title from the thread's human messages and resume automatic checks",
        positionals: [{ name: "thread", description: "Thread id", required: true }],
        async run(input, ctx) {
          const threadId = input.positionals.thread;
          const title = await serialize(threadId, () => processThread(threadId, undefined, true, ctx.signal), ctx.signal);
          if (title === null) throw new PluginCliError("No replacement written; the existing title was kept");
          return { exitCode: 0, stdout: `${threadId}: ${title}\n` };
        },
      }),
    },
  }));
  bb.events.on("experimental_thread.events", ({ thread, sequence }) => {
    if (thread.deletedAt == null && thread.originPluginId !== pluginId) return catchUp(thread.id, sequence, undefined, thread).then(() => {});
  });
  bb.events.on("thread.deleted", ({ thread }) => serialize(thread.id, async () => {
    seenSequence.delete(thread.id);
    await kv.delete(THREAD_PREFIX + thread.id);
  }));

  /** Whether BB confirms that a thread no longer exists. A failed read is not a confirmation. */
  async function gone(threadId: string, callSignal: AbortSignal) {
    try {
      return (await threads.get({ threadId, signal: callSignal })).deletedAt != null;
    } catch (error) {
      return z.object({ status: z.literal(404) }).safeParse(error).success;
    }
  }
  bb.background.service("reconcile", {
    async start(startupSignal) {
      // Records that exist before the scan: a thread created during the scan is never pruned.
      const stored = await kv.list(THREAD_PREFIX);
      // Snapshot IDs before processing: retitling can reorder the list.
      const knownIds = new Set<string>();
      const ids = new Set<string>();
      const orphans = new Set<string>();
      let complete = false;
      for (let offset = 0; !startupSignal.aborted; offset += PAGE_SIZE) {
        const page = await threads.list({ includeHidden: true, limit: PAGE_SIZE, offset, signal: startupSignal });
        for (const thread of page) {
          if (thread.deletedAt != null) continue;
          knownIds.add(thread.id);
          if (thread.originPluginId !== pluginId) {
            // An archived or hidden thread gets no new human message; its record waits until it returns.
            if (thread.archivedAt === null && thread.visibility !== "hidden") ids.add(thread.id);
          }
          // A helper that outlived its title check, such as across a restart.
          else if (thread.visibility === "hidden" && thread.title === helperTitle && !routes.isActiveHelper(thread.id) &&
            Date.now() - thread.createdAt >= HELPER_GRACE) orphans.add(thread.id);
        }
        if (page.length < PAGE_SIZE) { complete = true; break; }
      }
      // Remove the records of threads deleted while the plugin did not run.
      // The list can skip a thread that moves between pages, so BB must
      // confirm each deletion.
      if (complete) {
        let pruned = 0;
        for (const key of stored) {
          if (startupSignal.aborted) return;
          const threadId = key.slice(THREAD_PREFIX.length);
          if (knownIds.has(threadId) || pending.has(threadId) || !await gone(threadId, startupSignal)) continue;
          seenSequence.delete(threadId);
          await kv.delete(key);
          pruned++;
        }
        if (pruned) bb.log.info(`Auto Title removed ${pruned} records of deleted threads`);
      }
      for (const threadId of orphans) {
        if (startupSignal.aborted) return;
        const within = () => AbortSignal.any([startupSignal, AbortSignal.timeout(REAP_TIMEOUT)]);
        try {
          await bounded(within(), () => threads.stop({ threadId })).catch(() => {});
          await bounded(within(), () => threads.delete({ threadId, childThreadsConfirmed: true }));
          bb.log.info(`Auto Title removed orphaned provider helper ${threadId}`);
        } catch {
          if (!startupSignal.aborted) bb.log.warn(`Auto Title could not remove orphaned provider helper ${threadId}`);
        }
      }
      for (const id of ids) {
        if (startupSignal.aborted) return;
        await catchUp(id, undefined, startupSignal);
      }
      if (!startupSignal.aborted) bb.log.info(`Auto Title startup reconciliation complete: ${ids.size} threads`);
    },
  });
  bb.onDispose(() => { controller.abort(); });
}
