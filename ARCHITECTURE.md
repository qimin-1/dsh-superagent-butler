# Architecture

This repository is a fork of `deepseek-ai/dsh-superagent-prototype` (MIT, v0.1.0)
with a local-deployment mode and a depgraph event source added. This document
explains the shape so a change lands in the right place; the exact diff against
upstream is in [FORK-NOTES.md](FORK-NOTES.md), and the narrative design notes are
under `docs/000…008`.

## What the agent does

One repository, one agent. It listens for work requests (GitHub issues and
comments; optionally Feishu), opens a **ticket** for each accepted request, runs
that ticket in its own agent session and its own directory, and answers in the
original conversation — typically with a pull request.

The organising principle, from `docs/000-philosophy.md`: take as little human
attention as possible and give as much value as possible. An agent that can act
for a whole team can also waste a whole team's attention, so it acts only when
asked or when a rule the operator wrote allows it, and speaks only when someone
must act.

## Layers

```
src/index.ts            entry
src/app/                orchestration: setup, scheduling, ticket lifecycle
src/core/               domain decisions
src/admission.ts        is this request allowed to become a ticket
src/limits.ts           budgets: tokens, time, concurrent tickets
src/executor/           runs a ticket: session, directory, tools, tmux
src/sources/            where requests come from (GitHub, Feishu, depgraph)
src/deployment.ts       deployment shape: GitHub-backed or local
src/infra/              environment probing, gh shim, git config
src/client/             the panel
src/kv.ts               cursor and small state
```

The dependency arrow points one way: `app` → `core` / `executor` / `sources`,
never sideways between `sources`. A new request source is a module plus a
registration, not a new branch inside the scheduler.

## The ticket lifecycle

```
request (issue / comment / event)
  → admission      allow-list check, dedupe, policy
  → ticket         persisted work item, its own directory
  → executor       agent session, tools, shell, tmux
  → result         reply in the original conversation / PR
  → panel          what needs a person
```

Three properties matter and each exists because of a real failure mode:

- **Admission is a gate, not a filter.** A request that is not allowed must not
  become a ticket at all — filtering later means the executor has already run.
- **A ticket is confined to its own directory.** The executor's working directory
  is explicit; a ticket does not inherit the operator's.
- **A stall is visible.** A stuck ticket surfaces to the panel instead of running
  until a timeout with no signal.

## The two deployment shapes

| Shape | When | What changes |
|---|---|---|
| **GitHub-backed** | the deployment has a GitHub account, repo and CLI | upstream behaviour: requests arrive through the agent account's notifications |
| **Local** | no GitHub account, and at least one non-GitHub source is enabled | `repository` is empty; `gh` shim and environment verification degrade with an explicit reason instead of refusing to start |

The local shape is a fork addition (`src/app/setup.ts`,
`src/infra/environment.ts`). It exists so a single machine can run the agent
without a GitHub account. The important property: **degrading is explicit** —
the setup reports what is missing and why, rather than starting in a half-working
state.

## The depgraph source (fork addition)

`src/sources/depgraph.ts` turns dependency-graph scan events into work
candidates, without any network or credential:

```
dsh-depgraph plugin  →  events.jsonl  →  this source  →  inferred candidates  →  admission
                                              ↓
                                     butler-replies.jsonl  →  back to the panel
```

- **The file is the interface.** No socket, no token, no polling API.
- **Replies are append-only, idempotent, capacity-capped, atomically written.**
  A duplicate reply is safe; an unbounded log is not.
- **A missing `events.jsonl` is normal.** The plugin may not be installed; the
  poll loop degrades quietly instead of failing.
- **The cursor is `depgraph.since`** in `src/kv.ts` — incremental consumption, so
  a restart does not reprocess everything.

## Prompt and policy

Prompts live in `prompts/` and are documented in `docs/004-prompts.md`. Policy is
configuration, evaluated at admission; it is not scattered through the executor.
A rule the operator writes is the only thing that can authorise work nobody
explicitly asked for.

## Panel

`src/client/` renders what needs a person: tickets waiting for approval, tickets
failed, tickets done. It reads state through the app's own API; it does not
compute policy.

## Tests

`vitest` over `tests/`. Hermetic: no real GitHub call, no real Feishu call, no
real agent process, no real tmux. Fixtures use `example.com` hosts and obviously
fake tokens.

## What is deliberately not here

- **No autonomous scanning for things to do.** Work arrives through a source or a
  rule; the agent does not go looking.
- **No `pull_request_target`-style workflow** that would run untrusted PR code
  with maintainer secrets.
- **No second orchestration path.** The local shape and the GitHub shape share the
  same ticket lifecycle; only deployment resolution differs.
- **No silent retry.** A retry has a bound and reports exhaustion.
