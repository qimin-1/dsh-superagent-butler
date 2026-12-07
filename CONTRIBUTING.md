# Contributing to dsh-superagent (local fork)

This repository is a **fork** of `deepseek-ai/dsh-superagent-prototype` (MIT,
v0.1.0) with a local-deployment mode and a depgraph event source added. The
orchestrator, executor, admission logic, GitHub/Feishu sources and the panel are
upstream code, kept as-is. The exact diff is listed in
[FORK-NOTES.md](FORK-NOTES.md) — read it before changing anything, so a change is
not accidentally attributed to upstream or vice versa.

This fork does not track upstream and does not merge into it.

## Prerequisites

| Item | Version |
|---|---|
| Node.js | 22.19+ or 24+ |
| pnpm | any recent; lockfile is committed |
| git | 2.32+ |
| tmux | required by the executor |
| Python | 3.8+ |
| GitHub CLI | 2.48+ (only for a GitHub-backed deployment; the local mode degrades without it) |
| DeepSeek Harness | within the `engines.dsh` range in `package.json` |

`SETUP.md` is the operator-facing setup procedure. If you are working on the
code rather than deploying it, you do not need to run it — but reading it
explains what the app expects to find in the environment.

## The one command that matters

```bash
pnpm check
```

That is `typecheck` → `test` (vitest) → `build` (tsdown). All three must pass. A
change that only passes tests but breaks the build is not done.

## Where a change belongs

| Area | Path |
|---|---|
| Admission and limits | `src/admission.ts`, `src/limits.ts` |
| Domain and orchestration | `src/app/`, `src/core/` |
| Execution | `src/executor/` |
| Sources (GitHub, Feishu, depgraph) | `src/sources/` |
| Deployment and environment probing | `src/deployment.ts`, `src/infra/` |
| Panel | `src/client/` |
| Key-value cursor state | `src/kv.ts` |

**Fork-specific code is marked as such.** When you add something that exists
only in this fork, add a row to `FORK-NOTES.md`'s change table with the file, the
change and the reason. That file is the only place a future reader can tell a
deliberate fork divergence from an upstream bug.

## The depgraph source (fork addition)

`src/sources/depgraph.ts` polls `events.jsonl` written by the dsh-depgraph
plugin. The file is the interface — no network, no credentials. Replies go back
through `butler-replies.jsonl`, written atomically, idempotently, with a capacity
cap. The consumer cursor is `depgraph.since` in `src/kv.ts`.

Rules for changing it:

- **The reply file stays append-only and idempotent.** A duplicate reply must be
  safe to write; the reader deduplicates.
- **The capacity cap is not optional.** An unbounded reply log will eventually
  fill the disk of an unattended machine.
- **A missing `events.jsonl` is normal**, not an error: the plugin may not be
  installed. It must degrade quietly, not fail the poll loop.

## Tests

`vitest` over `tests/`. Tests are hermetic: no real GitHub call, no real Feishu
call, no real agent process, no real tmux session. A new behaviour needs a test;
a bug fix needs a test that fails before it.

Fixtures use `example.com` hosts and obviously fake tokens. Do not add a real
host, a real account login or a real repository name to a fixture — even in a
comment.

## Commit conventions

Conventional Commit prefixes (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`,
`chore:`). When a change touches fork-specific behaviour, say so in the message.

## Security and privacy

Never commit a token, a webhook secret, an app secret, a personal path or a real
host name. The setup procedure deliberately never asks for a secret in chat — keep
that property if you extend it. Report a vulnerability privately; see
[SECURITY.md](SECURITY.md).

## License

MIT, inherited from upstream (see [LICENSE](LICENSE)).
