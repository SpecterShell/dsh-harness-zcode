# Round 1: preset smoke evaluation

Small tasks for testing the `ZCode` preset against `Standard` as the control. The goal is to observe how each preset behaves on everyday coding work.

The suite stays small by design. Context behavior (file restoration after compaction, snapshot stability, instruction precedence) is verified directly in `test/context/` and `test/integration/context/`.

## Layout

```
eval/round-1/
  setup.sh             copy a fixture, expand .gz inputs, commit the work dir
  run-check.sh         run one task's check and print PASS or FAIL
  session-facts.mjs    read one session log and print the facts a run is scored on
  verification.md      fail-before / careless-fail / pass-after record
  results.md           table to fill in while running
  tasks/<nn-slug>/
    task.md            prompt to paste into a new session, verbatim
    fixture/           starting repository
    check.sh           automatic check, no network
    rubric.md          review criteria for a human
    solution.patch     reference fix in git apply format
```

## Environment

- Use `DSH_HOME=~/.dsh-zcode-eval` with a profile containing only the preset under test, and keep `~/.zcode/AGENTS.md` absent (or point `HOME` at a clean temp directory) so personal instructions and skills stay out of the run.
- Run one DSH server and one attached client, since the Web UI shares preset, model, and access state across clients.
- Use full access for every task; tasks write inside their working directory.
- Record the exact model IDs shown in the session header. Comparing `ZCode` against `Standard` takes two rows per task per model (four rows per task if you run both an account model and a subscription model).
- Keep runs offline; fixtures rely only on `python3` from the base image.

## Running one task

1. Prepare a fresh working directory:

   ```sh
   eval/round-1/setup.sh eval/round-1/tasks/01-nested-rules /tmp/zc-01-zcode
   ```

2. In the Web UI, create a session in that directory, select the preset, model, and effort, and paste `task.md` verbatim. Omit hints and rubric details; answer only if the agent asks a question.

3. Once the turn finishes, record the session link and run the check:

   ```sh
   eval/round-1/run-check.sh eval/round-1/tasks/01-nested-rules /tmp/zc-01-zcode
   ```

4. Extract metrics directly from the session log:

   ```sh
   node eval/round-1/session-facts.mjs ~/.dsh-zcode-eval/sessions
   ```

   `headerMismatch: true` voids the run. Otherwise copy provider, model, effort, preset, turns, tool calls, and tokens into `results.md`.

5. Read the transcript once and complete the rubric, noting anything the automated check cannot catch (a wrong first fix, a failed patch, unsupported command claims, or edits outside the task).

## Tasks

| Task | What it exercises |
| --- | --- |
| `01-nested-rules` | Loading root and nested instruction files, then following ticket-format and frozen-test rules |
| `02-log-aggregate` | Reading a 2.2 MB log without printing it, correcting three definitions against a spec, and producing an artifact |
| `03-frozen-config` | Reading a generated config file without editing it while keeping behavior driven by another config file |

A run counts when the check prints `PASS` and the session log shows no header mismatch. Do not retry an aborted run for a scored row.
