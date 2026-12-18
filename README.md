# Auto Title

Keep the title that still fits. Auto Title rechecks a BB thread after every ten human messages by default. It renames the thread only when the title no longer describes the work, and leaves hand-written titles alone when it can distinguish them.

## Set up

1. Install Auto Title and open **Settings → Plugins → Auto Title**. Choose a **Model source** under **Title model**, and optionally change the **Recheck interval** under **Title checks**.
2. To let Auto Title recognize BB’s machine-written titles, choose it under **Settings → AI services → Thread titles**. Leave commit messages and voice on their existing services.

```sh
bb settings ai-services set thread-title auto-title --plugin auto-title
bb auto-title sources
bb auto-title source <source-id>
bb auto-title interval <count>
bb auto-title retitle <thread-id>
```

`bb auto-title interval` without a count prints the current interval. The `retitle` command explicitly replaces a title, even a protected one, and resumes automatic checks. Reloads catch up from the saved cursor; a gap spanning several milestones triggers at most one check.

## Settings

Auto Title has two sections on its settings page.

| Section | Setting | What it does |
| --- | --- | --- |
| **Title model** | **Model source** | Chooses the model route. The refresh button reloads the live list and its readiness. |
| **Title model** | **Advanced → Custom endpoint** | Endpoint URL, model, and API key of an OpenAI-compatible endpoint. The fields are open when the source is **Custom endpoint**, and behind **Advanced** for every other source. |
| **Title checks** | **Recheck interval** | Human messages between title checks, from 1 to 100. The default is 10. |

Selecting a source saves it immediately. Press Enter or leave the interval field to save it. For a custom endpoint, enter both the URL and model and choose **Save endpoint**. Automatic skips incomplete endpoints.

The API key is stored in a file on the BB server host that only the server user can read. The settings page shows whether a key is saved, and can replace or clear it, but never receives the key. A changed interval applies to new messages only.

Settings from 0.4 and earlier, and a saved API key, move over on the first start after the upgrade. An earlier interval above 100 becomes 100.

## Model sources

**Automatic** tries these routes in order. Unavailable routes, errors, and unusable verdicts fall through. Choose a specific source to use only that route.

1. **Custom endpoint**: enter the full OpenAI-compatible chat completions URL, model name, and optional API key under **Title model**. HTTPS is required except on localhost. The key stays on the BB server host. Anthropic Messages is not supported as a custom wire format.
2. **BB Cloud**: uses your signed-in BB account with Cloud AI enabled and consumes its AI budget.
3. **Installed AI plugins**: discovers compatible RPCs, skips Auto Title itself, and uses BB’s Automatic order for providers with a registered title service. Other compatible providers are sorted by plugin ID. The picker displays readiness reported by BB; RPC-only providers are listed when their methods are discoverable.
4. **Thread provider**: uses a model that the provider offers to threads in a short hidden helper on the thread’s provider. It prefers a small model when one is listed. The helper runs in BB’s Personal project, on the thread’s host or on a server-placed provider, so it never mounts the project checkout. It needs at least one model listed for threads and tries the next listed model when a helper fails. The helper has no parent notifications and is stopped and deleted afterward. Providers can bill this like any other session. Automatic uses the provider’s `auto` permission mode when it offers one. When `full` is the provider’s only mode at or above `auto`, Automatic uses `full` if the host allows it. Explicitly choosing Thread provider allows the provider’s normal permission mode; a provider can still expose tools.

BB gives a title-service call eight seconds and does not pass a thread ID. Auto Title budgets seven seconds for first-title inference and never starts a provider helper there. If no fast route answers, it reports a failure, so BB tries its next AI service or its own fallback title; later milestones can improve it. Auto Title reports BB Cloud as ready only when the BB account is signed in and Cloud AI is on. A failed milestone or built-in regeneration keeps the current title.

### Publish a compatible completion RPC

A plugin can opt in by exposing both methods through discoverable plugin RPCs. No AI-service registration is necessary for discovery.

| RPC | Input Auto Title sends | Output Auto Title reads |
| --- | --- | --- |
| `models.list` | `{ scope: "fast_chat" }` | `{ models: [{ id: string, deprecated?: boolean, reasoning?: { supported: boolean, canDisable: boolean } }] }` |
| `chat.complete` | `{ model: string, scope: "fast_chat", prompt: string, maxTokens: 384, timeoutMs: number, reasoningEffort?: "none" }` | `{ text: string }` |

`timeoutMs` is 5000 for a first title and 9000 for a milestone check. The completion handler must accept plugin callers. A prompt contains bounded human text and asks for one JSON verdict: `{"verdict":"keep","title":null}` or `{"verdict":"replace","title":"New thread title"}`. Extra output fields are allowed. A wrapped JSON object is accepted, but a malformed or ambiguous response never updates a title.

## Title protection and inputs

Auto Title keeps up to 256 service-written titles for up to seven days. BB does not provide a thread ID to its AI service, so a hand title identical to a recent generated one can collide. Unattributed titles are otherwise protected, including existing titles on upgrade. A changed result from BB’s **Regenerate title** can clear protection at the next milestone. Auto Title rechecks the title before writing, but BB has no conditional update to eliminate the final read/write race.

Fit checks send the current title and up to 32 short excerpts from the opening, middle, and recent human messages to the selected model. Attachments and agent-only text are excluded. Agent and plugin sends, marked retries, and acceptance events don’t count. An unattributed script using the human send path can count as human.

## Develop locally

```sh
npm ci
npm run typecheck
npm test
npm run build
bb plugin install . --yes
bb plugin reload auto-title
```

Requires BB 0.50.1 with host Plugin SDK 0.6.157 or newer. Released under MIT.
