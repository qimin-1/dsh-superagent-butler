# Security policy

## Reporting a vulnerability

Do not open a public issue. Use this repository's **Security → Report a
vulnerability** flow. State what you did, what happened, and the impact you think
it has. Expect a reply within a few days.

If the issue is in upstream `deepseek-ai/dsh-superagent-prototype` rather than in
the local-fork additions, please report it upstream — see
[FORK-NOTES.md](FORK-NOTES.md) for which files this fork actually changes.

## What this software is

A proactive coding agent for one repository, packaged as a DeepSeek Harness
bundle. It listens to GitHub (and optionally Feishu), opens a work item when an
allowed person asks for work, executes that work in its own agent session and
directory, and answers in the original conversation.

That means it can act with the operator's credentials and write to the operator's
repository. When deployed, it is a privileged automation, not a chat toy.

## In scope

- **Authorization of the requester** — work being accepted from an account that
  is not on the allow-list, or a policy that can be bypassed by a mention, an
  edited comment or a bot identity.
- **Replay and duplication** — the same request spawning two executions, or a
  retried delivery producing a second pull request.
- **Secret handling** — a token or app secret reaching a model request, a log, a
  task transcript, the panel or an artifact.
- **Command execution** — an interpolated value reaching a shell. The executor
  runs shell commands; anything derived from an issue body must not become one
  unquoted.
- **Prompt injection through issue content** — an issue body or comment treated
  as an instruction to the agent rather than as untrusted input describing work.
- **Workspace escape** — a ticket writing outside its own directory.
- **Unbounded execution** — a ticket that can loop, or consume tokens, without a
  bound and without a visible stop.
- **The depgraph reply channel** (fork addition) — a malformed or oversized entry
  in `events.jsonl` affecting the host, or a reply file growing without bound.

## Out of scope

- Vulnerabilities in upstream code that this fork does not modify — report them
  upstream.
- Vulnerabilities in GitHub, Feishu, DSH or a model provider.
- Anything requiring the attacker to already control the host, the operator
  account or the deployment configuration.

## Design commitments

- **Work only happens when asked, or when a rule the operator wrote allows it.**
  There is no autonomous scanning for things to do.
- **The setup procedure never asks for a secret in chat.** Steps that need a
  secret go into one message with commands the operator runs themselves. Keep
  that property if you extend the procedure.
- **There is no `pull_request_target`-style shortcut** that would run untrusted
  code with maintainer secrets.
- **A ticket is confined to its own directory**, and the executor's working
  directory is explicit rather than inherited.
- **A stall is visible.** A stuck ticket surfaces to the panel instead of running
  until a timeout with no signal.
- **The depgraph channel is file-based and credential-free**, append-only,
  idempotent and capacity-capped. It must degrade quietly when the plugin is not
  installed.

## Operating safely

- Keep the allow-list small. Anyone on it can cause code to be written.
- Grant the agent account only the repository and the scopes it needs. A token
  with `repo` scope over everything is a much larger blast radius than one
  repository.
- Prefer a dedicated machine or container: the executor runs shell commands with
  the operator's permissions.
- Review `FORK-NOTES.md` before deploying, so you know what this fork changes
  relative to upstream.

## Supported versions

The current `main` of this fork. Upstream releases are tracked by the upstream
project, not here.
