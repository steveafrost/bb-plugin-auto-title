---
name: auto-title
description: Configure Auto Title's milestone checks, title protection, and model sources in BB.
---

Auto Title checks whether a title still fits after every ten human messages by
default. It keeps fitting or unattributed titles and changes only stale titles.

- `bb auto-title sources` lists live model sources and readiness.
- `bb auto-title source <source-id>` selects one. Automatic tries custom,
  BB Cloud, compatible installed plugin RPCs, then the thread provider.
- `bb auto-title retitle <thread-id>` explicitly replaces a protected title and
  resumes automatic checks.
- `bb auto-title interval` prints the interval. `bb auto-title interval <count>`
  sets it to a whole number from 1 to 100; it applies to new messages only.

The settings page (Settings → Plugins → Auto Title) has two sections. **Title
model** holds the model source and, under **Advanced**, the custom endpoint URL,
model, and API key; these fields are open when the source is Custom endpoint.
**Title checks** holds the recheck interval. `bb plugin config auto-title` no
longer changes these settings.

Use BB’s AI services settings to select Auto Title for thread titles. Built-in
Regenerate title can clear title protection when its changed result is observed
at the next milestone. Set the custom endpoint API key through the API key field
under Title model; don’t put it in chat or shell history. The key is stored on
the BB server host and is never returned to the page or to another plugin.
