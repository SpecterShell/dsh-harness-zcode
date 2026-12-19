# Benchmark

[简体中文](benchmark.zh-Hans.md)

This page documents the benchmark harness comparing the `ZCode` preset against DSH's **Standard** preset on the same model. All tasks, scripts, and raw tables live in [eval/](../eval/).

## Status

The check harness was verified on 2026-11-19 across all three round-1 tasks under three conditions: unmodified fixtures fail, a careless patch fails for the expected reason, and the reference patch passes. See [eval/round-1/verification.md](../eval/round-1/verification.md).

Round 1 has no recorded live model runs yet. A separate [SWE-bench pilot](../eval/scored/REPORT.md) records three resolved instances. Benchmark rows are populated only from session logs parsed by `eval/round-1/session-facts.mjs` and stored in [eval/round-1/results.md](../eval/round-1/results.md).

## What round 1 covers

Three everyday engineering tasks:

| Task | Behavior under test |
| --- | --- |
| `01-nested-rules` | Loading root and nested instruction files, then following ticket-format and frozen-test rules |
| `02-log-aggregate` | Inspecting a 2.2 MB log without dumping it into context, correcting three definitions against a spec, and writing an output artifact |
| `03-frozen-config` | Reading a generated config file without modifying it while keeping behavior driven by another config file |

Each task pairs an automated verification script with a transcript rubric. A run counts as a pass when the check prints `PASS` and its session log has no header mismatch.

## What is verified outside the benchmark

The benchmark scores final work products. Context-assembly behavior is verified separately under `test/context/` (restore selection and token caps, instruction discovery and budgets, prompt snapshots, microcompaction defaults, and workspace memory index handling). Those tests run in CI with a deterministic fake model and real DSH host services, catching any drift from the pinned ZCode rules.

## Running a row

See [eval/round-1/README.md](../eval/round-1/README.md) for the full procedure: start one isolated `DSH_HOME`, run one server with one attached client, give each run a fresh working directory, and record every number directly from the session log.
