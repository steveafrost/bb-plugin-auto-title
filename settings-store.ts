import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { sourceId } from "./contracts";
import { DEFAULT_INTERVAL, intervalSchema, MAX_INTERVAL } from "./counting";
import { endpoint } from "./endpoint";

export const SETTINGS_KEY = "settings:v1";
const SECRET_NAME = "customApiKey";

const customUrlSchema = z.string().refine((value) => {
  try { return !value || !!endpoint(value); } catch { return false; }
});
const fields = {
  modelSource: sourceId,
  customUrl: customUrlSchema,
  customModel: z.string(),
  interval: intervalSchema,
};
export type StoredSettings = { modelSource: string; customUrl: string; customModel: string; interval: number };
export type ServerSettings = StoredSettings & { customApiKey?: string };
export type PublicSettings = StoredSettings & { customApiKeySet: boolean };
export type SettingsPatch = Partial<StoredSettings> & { customApiKey?: string | null };
export const DEFAULT_SETTINGS: StoredSettings = { modelSource: "automatic", customUrl: "", customModel: "", interval: DEFAULT_INTERVAL };

/** Reads each field by itself, so one invalid value does not discard the others. */
function coerce(raw: Record<string, unknown>): StoredSettings {
  const read = <K extends keyof StoredSettings>(key: K): StoredSettings[K] => {
    const result = fields[key].safeParse(raw[key]);
    return (result.success ? result.data : DEFAULT_SETTINGS[key]) as StoredSettings[K];
  };
  return { modelSource: read("modelSource"), customUrl: read("customUrl"), customModel: read("customModel"), interval: read("interval") };
}

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The plugin's data directory, or undefined when the database is not a file. */
function pluginDirectory(bb: BbPluginApi): string | undefined {
  try {
    const name = bb.storage.database().name;
    return typeof name === "string" && path.isAbsolute(name) ? path.dirname(name) : undefined;
  } catch {
    return undefined;
  }
}

/** The values the host stored for `bb.settings` before 0.5, read without a write. */
async function readLegacySettings(dbPath: string, pluginId: string): Promise<Record<string, unknown>> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM plugin_settings WHERE plugin_id = ?").all(pluginId);
    const values: Record<string, unknown> = {};
    for (const row of rows) {
      if (typeof row.key !== "string" || typeof row.value !== "string") continue;
      try { values[row.key] = JSON.parse(row.value); } catch { /* An unreadable row falls back to its default. */ }
    }
    return values;
  } finally {
    db.close();
  }
}

export type SettingsStoreOptions = {
  /** The plugin's data directory. Defaults to the directory of the plugin database. */
  pluginDir?: string;
  /** The host database with the settings saved before 0.5. Defaults to `<dataDir>/bb.db`. */
  legacyDbPath?: string;
};

export function createSettingsStore(bb: BbPluginApi, options: SettingsStoreOptions = {}) {
  const kv = bb.storage.kv;
  let directory: { value: string | undefined } | undefined;
  const pluginDir = () => (directory ??= { value: options.pluginDir ?? pluginDirectory(bb) }).value;
  // The same file the host wrote for the secret setting, so a saved key survives the upgrade.
  const secretPath = () => {
    const dir = pluginDir();
    return dir === undefined ? undefined : path.join(dir, "secrets", SECRET_NAME);
  };
  // The plugin is the only writer of this key, so the values are read from storage once.
  // BB sends an event each second during a turn; each one needs the interval.
  let cached: StoredSettings | undefined;
  let migration: Promise<StoredSettings> | undefined;
  // One write at a time, so two updates cannot each overwrite the other's field.
  let writes: Promise<unknown> = Promise.resolve();

  async function migrate(): Promise<StoredSettings> {
    const dir = pluginDir();
    const dbPath = options.legacyDbPath ?? (dir === undefined ? undefined : path.resolve(dir, "..", "..", "bb.db"));
    let legacy: Record<string, unknown> = {};
    if (dbPath !== undefined && existsSync(dbPath)) {
      try {
        legacy = await readLegacySettings(dbPath, bb.pluginId);
      } catch (error) {
        // Not saved, so the next start tries again. Kept in memory, so this start reads the file once.
        bb.log.warn(`Auto Title could not read its earlier settings and uses the defaults: ${String(error)}`);
        return cached = { ...DEFAULT_SETTINGS };
      }
    }
    // An interval above the new limit keeps the nearest value the limit allows.
    if (typeof legacy.interval === "number" && Number.isInteger(legacy.interval) && legacy.interval > MAX_INTERVAL) legacy.interval = MAX_INTERVAL;
    const migrated = coerce(legacy);
    // A value saved while the migration ran wins.
    const current = await kv.get<Record<string, unknown>>(SETTINGS_KEY);
    if (current !== undefined) return cached = coerce(current);
    await kv.set(SETTINGS_KEY, migrated);
    if (Object.keys(legacy).length) bb.log.info("Auto Title moved its settings from the host settings form");
    return cached = migrated;
  }

  async function stored(): Promise<StoredSettings> {
    if (cached) return cached;
    const value = await kv.get<Record<string, unknown>>(SETTINGS_KEY);
    if (cached) return cached;
    if (value !== undefined && value !== null && typeof value === "object") return cached = coerce(value);
    migration ??= migrate().finally(() => { migration = undefined; });
    return migration;
  }

  /** Read from the file each time: the value is never held in memory between calls. */
  async function readSecret(): Promise<string | undefined> {
    const file = secretPath();
    if (file === undefined) return undefined;
    try {
      return (await readFile(file, "utf8")).trim() || undefined;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  async function writeSecret(value: string | null) {
    const file = secretPath();
    const next = value?.trim() ?? "";
    if (!next) {
      if (file === undefined) return;
      await unlink(file).catch((error: unknown) => { if (!isMissing(error)) throw error; });
      return;
    }
    if (file === undefined) throw new Error("Auto Title cannot store an API key because its data directory is not available");
    const dir = path.dirname(file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, `.${SECRET_NAME}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, next, { mode: 0o600, flag: "wx" });
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function hasCustomApiKey(): Promise<boolean> {
    return (await readSecret()) !== undefined;
  }

  return {
    /** For server callers only: includes the API key. */
    async get(): Promise<ServerSettings> {
      const [settings, customApiKey] = await Promise.all([stored(), readSecret()]);
      return { ...settings, ...(customApiKey === undefined ? {} : { customApiKey }) };
    },
    /** The values without the API key: no file is read. */
    async values(): Promise<StoredSettings> {
      return { ...await stored() };
    },
    /** Safe to return from an RPC: reports only whether a key is saved. */
    async getPublic(): Promise<PublicSettings> {
      const [settings, customApiKeySet] = await Promise.all([stored(), hasCustomApiKey()]);
      return { ...settings, customApiKeySet };
    },
    hasCustomApiKey,
    /** Validates the whole patch before it writes any part of it. */
    update(patch: SettingsPatch): Promise<void> {
      const { customApiKey, ...rest } = patch;
      const changes: Partial<StoredSettings> = {};
      if (rest.modelSource !== undefined) changes.modelSource = fields.modelSource.parse(rest.modelSource);
      if (rest.customUrl !== undefined) {
        const customUrl = rest.customUrl.trim();
        if (customUrl) endpoint(customUrl);
        changes.customUrl = customUrl;
      }
      if (rest.customModel !== undefined) changes.customModel = rest.customModel.trim();
      if (rest.interval !== undefined) changes.interval = fields.interval.parse(rest.interval);
      const write = writes.catch(() => {}).then(async () => {
        if (Object.keys(changes).length) {
          const next = { ...await stored(), ...changes };
          await kv.set(SETTINGS_KEY, next);
          cached = next;
        }
        if (customApiKey !== undefined) await writeSecret(customApiKey);
      });
      writes = write;
      return write;
    },
  };
}
export type SettingsStore = ReturnType<typeof createSettingsStore>;
