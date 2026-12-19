# Compression

[简体中文](compression.zh-Hans.md)

Long conversations are compressed so work can continue in a fresh context. This preset has two mechanisms: full compaction, which summarizes the conversation and then restores a bounded set of recently used files, and microcompaction, which clears old tool results. They are separate mechanisms.

![Estimated active context over session steps](figures/compression-timeline.svg)

The example uses a 200,000-token window. At the start of steps 12 and 22, active context has reached the default 90% threshold. Each full compaction reduces the context carried into later steps. Step 9 shows optional microcompaction. When enabled, a host call at or above 70% can shorten the next model request if it saves at least 256 estimated tokens. The hollow point shows that request’s size. Later steps continue along the solid line.

## Full compaction

![Full compaction](figures/compression-full.svg)

Full compaction runs on the agent's pre-step scheduler. When the estimated token count crosses the configured threshold, the engine summarizes the compactable range of the conversation into one checkpoint, then restores up to five recently used files.

The assembled request keeps the system and developer instructions and the tool schemas. The compactable role-message range becomes a single summary checkpoint produced by the model. The engine rereads recent files from disk and appends their current contents after the summary.

The restore is bounded in three ways: at most five files, at most 5000 tokens per file, and at most 50000 tokens in total. Only files touched by Read, Write or Edit qualify, and they are selected newest first. The plan file, instruction files and the memory index are excluded. Before each file is read, the engine authorizes it through the real Read tool's policy path, checking the requested spelling, the cwd-resolved requested path and the canonical path. A denied file still counts toward the five-file limit. A file over the per-file cap appears only as a reference notice.

In the figure, six files A to F are read in order, A oldest to F newest. After the summary, the five newest files F, E, D, C and B are restored. The oldest file A is not restored, because the restore keeps at most five.

Full compaction is on by default. The engine resolves the active model's context window via `ctx.llm.resolveModelInfo` first (falling back to session `request/context`), summarizes the range with ZCode's structured `<analysis>`/`<summary>` prompt and summary formatter, and checks that the full post-compaction context (summary plus restored files) actually shrinks token usage. The threshold is the `compactionThreshold` setting, 0.9 by default. If the summary model call fails, ends at its token cap, or omits a valid `<summary>` block, compaction fails cleanly and leaves the surface and event stream untouched. After three consecutive automatic failures on the same route and context window, a per-session circuit breaker pauses automatic retries until a 5-minute cooldown elapses, measured tokens grow by at least 16,384, the model route or window changes, or a manual `/compact` succeeds (failed, cancelled, or no-op manual attempts keep the breaker open).

## Microcompaction

![Microcompaction](figures/compression-micro.svg)

Microcompaction clears the text of old tool results inside a single request projection. It is off by default and must be enabled through `microcompactionEnabled`.

Microcompaction runs when `compactIfNeeded` is invoked and the estimated token count is at or above the `microcompactionThreshold` ratio of the context window, 0.7 by default. It keeps ordinary messages, error results, media results, non-compactable tool results, and the five most recent compactable tool-result groups (grouping parallel tool calls from the same assistant turn), and replaces all text blocks of older compactable tool results (`Read`, `Bash`, `Grep`, `Glob`, `WebFetch`, `WebSearch`, `Edit`, `Write`, `ApplyPatch`) with `[Old tool result content cleared]` when doing so saves at least 256 estimated tokens.

Only the next primary model request uses the shortened tool results; auxiliary requests (`purpose` set) pass through without consuming or invalidating the pending state, and stale or aborted request signals discard it cleanly. The session history retains the original messages.

## Settings

The preset uses a window ratio for full compaction and adopts upstream ZCode's structured `<analysis>`/`<summary>` prompt, file-restoration limits, and grouped tool-name microcompaction rules, paired with a harness-managed recoverable 3-failure circuit breaker (5-minute cooldown, 16,384-token growth threshold, half-open probe, and successful manual `/compact` reset). [Threshold policy](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/policy.ts) · [Compaction prompt](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/prompt.ts) · [File restoration](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/runtime/helpers/compact-post-reminders.ts) · [Microcompaction](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/core/src/compact/microcompact.ts)

| Setting | Default | Effect |
| --- | --- | --- |
| `compactionEnabled` | On | Enables full compaction. |
| `compactionThreshold` | 0.9 | Context pressure ratio that triggers full compaction. |
| `microcompactionEnabled` | Off | Enables microcompaction. |
| `microcompactionThreshold` | 0.7 | Context pressure ratio that triggers microcompaction. |
