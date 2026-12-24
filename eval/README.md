# Evaluation

Benchmark and verification suites for the ZCode presets. Each suite lives in its own directory with its tasks, scripts, and records.

- [Round 1](round-1/README.md): three coding tasks exercising nested instruction loading, bounded log inspection, and frozen config handling. Fixtures are verified to fail before and pass after `solution.patch` in [round-1/verification.md](round-1/verification.md); no live model runs have been recorded in [round-1/results.md](round-1/results.md) yet.
- [Live smoke](live-smoke/README.md): headless DSH profile composition and scripted-model plumbing check (`eval/live-smoke/run-smoke.sh`).
- [Scored pilot](scored/REPORT.md): three SWE-bench Verified instances graded with the official container harness (`eval/scored/runner.ts`).

## Operational safeguards

- Use one isolated evaluation home per operator (for example `DSH_HOME=~/.dsh-zcode-eval`) with a dedicated profile so personal instructions and skills do not alter runs.
- Run one DSH server and one attached Web UI client at a time; clients share preset, model, and access state and can retarget an in-flight run.
- Score every model run from `eval/round-1/session-facts.mjs` plus `run-check.sh` output (never from transcript memory), and verify every task check fails on the untouched fixture and passes on `solution.patch`.
- Run automated proofs through `pnpm test` (which uses explicit globs) rather than bare `node --test`, since auto-discovery executes helper files under `test/fixtures/`.

Summary notes live in [docs/benchmark.md](../docs/benchmark.md).
