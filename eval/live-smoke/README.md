# Live smoke

Boot an isolated DSH profile with this bundle and a scripted model, run one headless task, and read the resulting session facts. The scripted model always returns a fixed reply, so this script checks profile composition and plumbing only.

```sh
eval/live-smoke/run-smoke.sh
```

The run uses a temporary `DSH_HOME`, leaving personal profiles, credentials, and sessions untouched. Output lines:

- `home` and `work`: temporary roots for inspection.
- `exit`: headless process exit status.
- `answer`: scripted model output.
- `facts`: provider, model, preset, turns, tool calls, and tokens parsed by `eval/round-1/session-facts.mjs`.

A smoke run passes when `exit` is `0`, `facts` reports `provider=scripted`, and the session log parses cleanly.

## Composition notes

1. Profile patch entries that add new rows (`agent-preset-registry`, `dsh-scripted-model`, and `agent-default-model`) must live under `- insert:`; bare `- id:` entries only modify existing rows.
2. The headless one-shot runner does not compose `agentPresets`, so `facts` reports `preset=unknown` by design. Use the Web UI or the mounted integration tests under `test/integration/` to exercise full preset composition.
