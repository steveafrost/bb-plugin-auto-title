import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { intervalSchema } from "./counting";

export const sourceId = z.string().regex(/^(?:automatic|custom|cloud|provider|plugin:[a-z0-9_-]+)$/);
const choices = z.array(z.object({ id: z.string(), name: z.string(), status: z.object({ ready: z.boolean(), message: z.string().optional() }) }));
/** What the Settings page may see. The API key itself never leaves the server. */
export const settingsSnapshot = z.object({
  modelSource: z.string(),
  customUrl: z.string(),
  customModel: z.string(),
  customApiKeySet: z.boolean(),
  interval: z.number(),
  choices,
});
export type SettingsSnapshot = z.infer<typeof settingsSnapshot>;
export const settingsUpdate = z.object({
  modelSource: sourceId.optional(),
  customUrl: z.string().optional(),
  customModel: z.string().optional(),
  /** `null` or an empty string clears the saved key; omitted leaves it as it is. */
  customApiKey: z.string().nullable().optional(),
  interval: intervalSchema.optional(),
});
export type SettingsUpdate = z.infer<typeof settingsUpdate>;

export const sourceContract = defineRpcContract({
  "sources.list": {
    input: z.null(),
    output: z.object({ selected: z.string(), choices }),
  },
  "sources.set": { input: z.object({ source: sourceId }), output: z.object({ selected: z.string() }) },
  "settings.get": { input: z.null(), output: settingsSnapshot },
  "settings.update": { input: settingsUpdate, output: settingsSnapshot },
});
