# Compression

[简体中文](compression.zh-Hans.md)

Long sessions use two independent mechanisms to stay within the model's context window: full compaction summarizes the conversation and restores recently touched files, while microcompaction shortens older tool results for a single request.

![Estimated active context over session steps](figures/compression-timeline.svg)

The chart uses a 200,000-token window. At steps 12 and 22, active context reaches the default 90% threshold and full compaction drops context size for subsequent steps. Step 9 illustrates optional microcompaction: when enabled at or above 70%, a request that saves at least 256 estimated tokens uses the smaller context shown by the hollow point, and later steps resume on the solid line.

## Full compaction

![Full compaction](figures/compression-full.svg)

Full compaction runs in the agent's pre-step hook. When estimated tokens cross `compactionThreshold`, the engine summarizes the compactable conversation range into a single checkpoint and rereads up to five recently used files from disk.

The rebuilt request retains system and developer instructions plus tool schemas. The compactable message range becomes one model-generated summary checkpoint, followed by the current contents of the restored files.

File restoration has three limits: at most five files, 5,000 tokens per file, and 50,000 tokens total. Only files touched by `Read`, `Write`, or `Edit` qualify, ordered newest first; plan files, instruction files, and the memory index are excluded. Before reading each candidate, the engine checks authorization through the real `Read` tool policy path across the requested spelling, the cwd-resolved path, and the canonical path. A denied file still consumes one of the five slots, and a file exceeding the per-file cap is attached as a reference notice.

In the diagram, files A through F are read in order (A oldest, F newest). After the summary, the five newest files (F, E, D, C, B) are restored and file A is omitted.

Full compaction is on by default at `compactionThreshold: 0.9`. The engine resolves the model's context window via `ctx.llm.resolveModelInfo` (falling back to session `request/context`), generates the summary with ZCode's structured `<analysis>`/`<summary>` prompt, and verifies that the combined post-compaction context (summary plus restored files) reduces token usage. If the summary call fails, hits its output cap, or omits a valid `<summary>` block, compaction stops and leaves the session surface untouched. After three consecutive automatic failures on the same route and context window, a per-session circuit breaker pauses automatic retries until a 5-minute cooldown elapses, tokens grow by at least 16,384, the route or window changes, or a manual `/compact` succeeds (failed, cancelled, or no-op manual attempts keep the breaker open).

## Microcompaction

![Microcompaction](figures/compression-micro.svg)

Microcompaction clears text inside older tool results for one model request. It is off by default (`microcompactionEnabled: false`).

When enabled and estimated usage reaches `microcompactionThreshold` (default `0.7`), microcompaction keeps ordinary messages, error results, media results, non-compactable tool results, and the five most recent compactable tool-result groups (grouping parallel calls from the same assistant turn). Older compactable tool results (`Read`, `Bash`, `Grep`, `Glob`, `WebFetch`, `WebSearch`, `Edit`, `Write`, `ApplyPatch`) have their text blocks replaced with `[Old tool result content cleared]` whenever doing so saves at least 256 estimated tokens.

Only the next primary model request uses the shortened results; auxiliary requests (`purpose` set) pass through untouched, and stale or aborted request signals discard the pending projection. The session log keeps all original messages.

## Settings

Full compaction and microcompaction follow upstream ZCode's structured `<analysis>`/`<summary>` prompt, file-restoration caps, and grouped tool-name rules, paired with the recoverable 3-failure circuit breaker. [Threshold policy](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/policy.ts) · [Compaction prompt](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/prompt.ts) · [File restoration](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/runtime/helpers/compact-post-reminders.ts) · [Microcompaction](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/microcompact.ts)

| Setting | Default | Effect |
| --- | --- | --- |
| `compactionEnabled` | On | Enables automatic full compaction. |
| `compactionThreshold` | `0.9` | Context-window ratio that triggers full compaction. |
| `microcompactionEnabled` | Off | Enables request-scoped microcompaction. |
| `microcompactionThreshold` | `0.7` | Context-window ratio required before microcompaction runs. |
