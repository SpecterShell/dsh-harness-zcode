# Contributing

Bug reports and pull requests are welcome. Open an issue first for larger changes so we can agree on the design before writing code.

## Setup

Requires Node.js 24.9 or later, pnpm, and DeepSeek Harness (`>=0.3.0-rc.1 <0.4.0-0` or `>=0.4.0-alpha.3 <0.5.0-0`):

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.5
pnpm install
pnpm build
```

Linux sandbox integration tests also require `bubblewrap` (`bwrap`).

## Tests

```sh
pnpm typecheck
pnpm build
pnpm test          # full suite
pnpm test:unit     # root unit tests
pnpm test:proofs   # integration and runtime proofs
pnpm test:pack     # packed-install checks
```

Tests locate DSH through `dsh` on `PATH`. Set `DSH_PACKAGE_ROOT` (path to `@deepseek-ai/dsh`) or `DSH_NATIVE_ANCHOR` (path to its `package.json`) to target another installation, and set `ZCODE_CHECKOUT` to a local ZCode checkout for upstream parity checks. Tests run real local processes in temporary directories and make no LLM calls.

## Trying a local build

Use a separate DSH home so your personal settings, sessions, and instruction files stay isolated.

POSIX shell:

```sh
export DSH_HOME=~/.dsh-zcode-dev DSH_AGENTS_HOME=~/.dsh-zcode-dev/agents
dsh --profile zcode-dev --from-default-profile web --dump-config > /dev/null
dsh plugin --profile zcode-dev add link:$PWD
dsh --profile zcode-dev --port 13181
```

PowerShell (Windows):

```powershell
$env:DSH_HOME = "$HOME\.dsh-zcode-dev"
$env:DSH_AGENTS_HOME = "$HOME\.dsh-zcode-dev\agents"
dsh --profile zcode-dev --from-default-profile web --dump-config | Out-Null
dsh plugin --profile zcode-dev add "link:$PWD"
dsh --profile zcode-dev --port 13181
```

Sign in to a model provider in the Web UI. Run `pnpm build` and restart DSH after each edit.

## Evaluation

See [eval/round-1/README.md](eval/round-1/README.md) for the benchmark setup and runner procedure. Evaluate behavior changes across the presets they touch against the documented baseline.

## Style

Write TypeScript compatible with Node's type stripping (avoid enums, namespaces, and constructor parameter properties). Keep `lib/client.js` decoupled from internal DSH Client packages so only `react` remains external at runtime. Add a short comment where intent is non-obvious, and write imperative commit subjects ("Add ...", "Fix ...").

## Releases

1. Add a version heading in `CHANGELOG.md`.
2. Update `version` in `package.json`.
3. Commit, tag `vX.Y.Z`, and push the tag.

The release workflow runs CI checks on Linux and Windows, packs the tarball with a build-provenance attestation, stages the package on npm with provenance, and creates the GitHub release with the tarball and notes. Hyphenated tags such as `v0.3.0-rc.1` are marked as prereleases. After staging completes, promote the version on npmjs.com or with `npm stage approve`.
