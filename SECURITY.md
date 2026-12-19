# Security policy

## Supported versions

Security fixes target the latest release.

## Reporting a vulnerability

Do not open a public issue. Report vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/SpecterShell/dsh-harness-zcode/security/advisories/new). Expect a response within a week.

Include the package version, DSH version, selected preset, provider and model, and the steps or sanitized session log needed to reproduce the issue.

## Scope

This package reads files, writes files, and runs shell commands on the user's machine under DSH's sandbox and approval policy. Any tool behavior that bypasses sandbox enforcement or approval, or leaks state across agents, is a security bug in this package.

Issues in DeepSeek Harness itself, its sandbox implementation, upstream ZCode, or a model provider belong to those respective projects.

## Verifying a release

Every release publishes with npm provenance, and the GitHub release tarball carries a build-provenance attestation:

```sh
npm audit signatures
gh attestation verify dsh-harness-zcode-X.Y.Z.tgz --repo SpecterShell/dsh-harness-zcode
```
