# Context Keeper

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![OpenCode](https://img.shields.io/badge/OpenCode-V2-333333)](https://opencode.ai/)
[![MIT License](https://img.shields.io/badge/License-MIT-blue)](LICENSE)
[![Tests: 39 passing](https://img.shields.io/badge/Tests-39%20passing-brightgreen)](#development)

Context Keeper is an OpenCode V2 plugin that trims old tool output, keeps the full text in a searchable local archive, and carries a short task card across compaction. The model probably doesn't need yesterday's 800-line file read in every request. It might still need line 417.

## Features

- **Lossless archive:** recover archived UTF-8 text with `memory_get`, including line endings and trailing whitespace.
- **Automatic context trimming:** shorten older `read`, `grep`, and `glob` results without a separate model call. Keep recent rounds and the latest result of each tool intact when selecting new replacements.
- **Task cards:** save the goal, constraints, findings, dead ends, and next step in SQLite.
- **FTS5 search:** look up old records by words, paths, or symbols. If SQLite lacks FTS5, search falls back to `LIKE`.
- **Fail-safe trimming:** the plugin needs a matching archive record and a saved replacement before it rewrites a result. If the archive or replacement write fails, the request continues with its original text.

## Installation

Context Keeper targets OpenCode V2 and uses `@opencode/plugin` 2.2.6. Run this from the checkout root:

```sh
bun install --frozen-lockfile --ignore-scripts
```

Both `bun install` and `npm install` read `overrides` only from the root `package.json`, so run the install from the Context Keeper checkout.

Open the checkout in OpenCode. The included `.opencode/plugins/shim.ts` loads the plugin.

To use the checkout from a different project, add its path relative to that project's `opencode.json`:

```json
{
  "plugins": ["./context-keeper"]
}
```

This example assumes the checkout is a `context-keeper` subdirectory of the project. Load the plugin only once per project. If your OpenCode policies restrict tools, allow `memory_search`, `memory_get`, and `card_update` where appropriate.

## How it works

### Why long sessions forget details

An agent can make dozens of tool calls before it sends a single answer. Each round adds more text to the next model request. OpenCode's built-in summary compaction makes room by summarizing old conversation and keeping some recent context. The summary might remember that a migration test failed and leave out the exact error. The old message can still exist in OpenCode's history even when the model no longer sees it.

### Archive the original, then shorten the request

Context Keeper archives user text and completed or failed tool results in a project-local SQLite database. Before it shortens a tool result, it checks that the original text matches the archived copy. The excerpt ends with `[archive_id: …]`. The agent can pass that ID to `memory_get` to retrieve the stored text byte for byte. If the ID has dropped out of the model's view, `memory_search` can find it again.

The archive preserves the text OpenCode gave the plugin. Multi-part text is joined with line feeds before storage. The plugin cannot recover output that OpenCode already truncated before archiving.

### Trim tool output while the agent is working

The `context` hook runs before a normal request goes to the model, including follow-up requests after tool calls. The default budget target is 75% of the model window, with a 90% safety multiplier. New trimming therefore starts above **67.5% by the plugin's token estimate**. The estimate uses character counts, so it may differ from the percentage shown by OpenCode.

If the request is over budget, the plugin replaces eligible old output with excerpts. It leaves call IDs, result types, and the transcript intact. It stores each replacement in SQLite so later requests can reuse the same text, including after a restart. If nothing eligible would make the request smaller, there is nothing to trim.

### Pass the task card through native compaction

OpenCode still decides when to compact, using its own context budget. It can compact before 100%, and you can request it manually with `/compact`. When OpenCode calls the compaction hook, Context Keeper adds the task card to the summarizer's system prompt. In the default `afterCompaction` mode, it also adds the card to later working requests in the same session.

For example, a summary may say "continue the migration." The task card can keep the more useful constraint "preserve the old config format" and the next step "run compatibility tests." The agent has to save those details with `card_update` first.

### What you get out of it

Shorter requests can reduce input-token use and cost, depending on the provider's cache and pricing. A long tool loop can free up space before it finishes. If a detail falls out of the model's window, the agent can look up the original data instead of reconstructing it from a summary.

## Configuration

Create `.opencode/context-keeper.json` in your project to override any of these defaults. Remove the `//` lines before copying this annotated example: the config file accepts strict JSON.

```jsonc
{
  // Keep the archive local and look up records in the current session by default.
  "archivePath": ".opencode/context-keeper.sqlite",
  "searchScope": "session",
  "neverArchiveGlobs": [".env*", "*.pem", "*id_rsa*", "*.key", "*credentials*"],
  // Set a shorter deadline for SQLite locks than for session-history reads.
  "debugHooks": false,
  "historyReadTimeoutMs": 2000,
  "sqliteBusyTimeoutMs": 1000,
  // Start looking for old output above 0.75 × 0.9 of the estimated window.
  "contextWindowOverride": null,
  "fallbackContextWindow": 100000,
  "contextBudgetRatio": 0.75,
  "budgetSafetyMargin": 0.9,
  "charsPerToken": 3.5,
  "recentRoundsToKeep": 4,
  "excerptChars": 400,
  "maxErrorBytes": 8192,
  // Carry the saved card through native compaction and into later requests.
  "cardInjection": "afterCompaction",
  "cardMaxChars": 1500,
  // Archived snippets enter the prompt automatically only when enabled.
  "autoSearch": {
    "enabled": false,
    "limit": 3,
    "triggers": []
  }
}
```

- **Model window:** the plugin looks up the model's context limit. Set `contextWindowOverride` if that value is wrong or looks like a placeholder. `fallbackContextWindow` applies when the catalog has no usable limit.
- **Card modes:** `boundary` supplies the card only to compaction. `afterCompaction` also supplies it to working requests after compaction or when resuming with a saved card. `always` also supplies it before the first compaction.
- **Search:** `session` keeps results in the current session. `all` allows reads across sessions in the same archive. When enabled, `autoSearch` refreshes its suggestions when the working path, tool, or a configured trigger in the latest user text changes.
- **Timeouts:** both values must be positive integers, and SQLite's busy timeout must be shorter than the history-read timeout.

## Tools

| Tool | Use it to |
| --- | --- |
| `memory_search({ query, limit })` | Find archived records. Returns up to five by default and accepts a limit up to 20. |
| `memory_get({ id })` | Retrieve the full stored text for a result. |
| `card_update({ goal, constraints, findings, dead_ends, next_step })` | Change only the fields you send. Arrays replace the existing arrays. `findings` and `dead_ends` take entries shaped like `{ "text": "...", "refs": ["<archive ID>"] }`. |

## Security and limitations

- **SQLite is unencrypted.** Prompts, tool output, and cards can contain secrets. `neverArchiveGlobs` filters recognized tool arguments; it does not redact text or reliably catch secrets in output. Keep the database and its sidecar files out of source control. Add a Git ignore rule if you choose a custom archive name.
- **Keep `autoSearch` off for untrusted material.** It is disabled by default. Search excerpts and card references can put historical text into a model request. Treat that text as untrusted, and leave `searchScope` set to `session` unless you intend to share memory across sessions.
- The archive has no automatic retention policy. Large histories can use significant disk space, and one large `memory_get` result can still fill a model's context window.
- The checkout pins patched transitive dependencies. Installing the packed plugin as an npm dependency does not apply the checkout's overrides; use the source installation above.
- OpenCode's V2 plugin API is in beta. Compatibility was checked against 2.2.6; newer releases may change hook or message behavior.

## Development

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
```

The acceptance test simulates OpenCode hooks, runs a long tool loop, and reopens the SQLite archive. For a live smoke test, read this file in OpenCode, find the result with `memory_search`, and retrieve it with `memory_get`. Save a constraint with `card_update`, run `/compact`, and continue the same session.

## License

[MIT](LICENSE)
