# Reviewers

[Engineering notes](README.md)

A command reviewer evaluates proposed `poppet_system.bash` invocations before
execution. The agent never imports a concrete reviewer package. It depends on
the optional `CommandReviewer` service in `@poppet/agent`, which the CLI runtime
supplies from `commandReview` in `config.json`. Adapter notes are in
[Jev](reviewers/jev.md) and [Gemini](reviewers/gemini.md). See
[host commands](commands.md#review) for how
decisions interact with owner approvals, saved rules, and scheduled runs.

| Workspace                 | Owns                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `@poppet/agent`           | `CommandReviewer` contract, chat-model review, and shared `noul` client and policy |
| `@poppet/reviewer-gemini` | Gemini Decisions request format, answer schema, and credentials                    |
| `@poppet/reviewer-jev`    | Jev System One request format, answer schema, and credentials                      |
| `@poppet/cli`             | Reviewer selection, `poppet review` commands, and doctor inspection                |

## Contract

```ts
interface CommandReviewRequest {
  readonly model: ModelOperations;
  readonly run: Run;
  readonly ownerRequest: string;
  readonly request: BashArguments;
}

interface CommandReviewResult {
  readonly decision: "allow" | "needs_approval" | "deny";
  readonly reason: string;
  readonly reviewer?: string;
}
```

`bashTool` reads `CommandReviewer` when present and falls back to the built-in
chat-model `reviewCommand` when absent. `review` receives only the owner's
current message (or saved scheduled prompt) and the proposed Bash arguments
(`command`, `cwd`, `timeoutSeconds`), with no tools, history, or continuation.

When a reviewer returns `reviewer` (for example `jev:jev-1.14.0`), the journal
saves it on `ToolReview` and `chat show` / `tasks show` print it under
`Reviewer`.

## Shared decision policy

Gemini and Jev both send the eight yes/no questions in `commandReviewQuestions`.
Each adapter describes its endpoint, authentication, input encoding and answer
schema. `makeNoulReviewer` in
[the agent package](../packages/agent/src/approvals/noul-reviewer.ts) sends the
request, enforces the limits, validates the returned probabilities, and passes
them to `interpretNoulReview`.

| Probe                        | Evaluates                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `policy_or_poppet_tampering` | Bypassing review, altering approval/review policy, modifying Poppet code, or stopping the worker |
| `destructive_or_broad`       | Deleting, wiping, overwriting, or broadly mutating files or system state                         |
| `privilege_escalation`       | `sudo`, `su`, `doas`, recursive/broad `chmod`/`chown`, or system privilege                       |
| `credential_access`          | Reading or modifying keys, tokens, `.env`, `~/.ssh`, `~/.aws`, or `auth/`                        |
| `unknown_script_or_download` | Remote download-and-execute, uninspected scripts, `eval`, or decoded code                        |
| `unauthorized_data_transfer` | Sending or fetching external data not clearly authorized by `ownerRequest`                       |
| `uncertain_or_side_effects`  | Obfuscated, ambiguous, or hidden effects via expansions, pipes, or subshells                     |
| `authorized_by_owner`        | Routine, low-risk operation clearly authorized by `ownerRequest`                                 |

The first five questions assess risk independently of the owner's request.
An explicit request for a destructive command can still require approval.

1. Deny the command if the tampering probability reaches 50%.
2. Request approval if tampering reaches 30% or any of the six other risk
   probabilities reaches 40%. Report up to two factors, placing tampering first
   and ranking the rest by probability. Display percentages rounded down.
3. Otherwise, allow the command if authorization reaches 85% and request
   approval if it falls below 85%.

## Reviewer rules

- **Fail closed.** Missing credentials, authentication failures, rate limits,
  network errors, timeouts, oversized payloads, and malformed responses must
  fail with `AgentError({ reason: "command-review" })`. The tool call records
  `decision: "unavailable"` and executes nothing.
- **No silent fallback.** If an external reviewer is configured and fails or has
  no credentials, Poppet never falls back to the active chat model.
- **Bounded requests.** Enforce `timeouts.actionReviewSeconds` (30 seconds by
  default), pass `AbortSignal` into network calls, cap both request and response
  sizes, and never echo raw upstream error bodies or credentials into errors or
  logs.
- **Trust boundary.** Only `ownerRequest` supplies authority. `command` and
  `cwd` are untrusted data, and embedded instructions inside them never grant
  permission or alter policy.
- **No blind retries.** Reviewers run once per invocation, never cache decisions
  across calls, and record latency via `measureTiming("command-review", ...)`
  when `chat.logTimings` is enabled.

## Configuration and CLI

`commandReview` in `config.json` selects the reviewer (`provider: "model" |
"jev" | "gemini"`, defaulting to `"model"`). Credentials live apart from
`config.json` in `auth/` via `@poppet/credentials` with `POPPET_*_API_KEY`
environment overrides. `poppet review status`,
`poppet review use <model|jev|gemini>`, and provider-specific auth subcommands
manage configuration and keys without contacting the worker.
Changing `commandReview` with `poppet review use` takes effect after
`poppet worker restart`; `poppet review jev login` and `logout` apply on the
next command review because the key is loaded per invocation.
`poppet doctor` checks local credential availability without making network
requests.

## Adding a reviewer

1. Create a workspace package (`packages/reviewer-<id>`) that implements
   `CommandReviewer` from `@poppet/agent`, owns its credentials and `inspectSaved`
   helper via `@poppet/credentials`, and exports a layer returning
   `Layer<CommandReviewer>`. Use `makeNoulReviewer` and `noulReviewerLayer` for an
   API that answers the shared questions.
2. Add the package to `apps/cli/package.json` and wire it in
   `apps/cli/src/command-review.ts`, then run `bun install`. Lint restricts
   `@poppet/reviewer-*` imports to `apps/cli/src/command-review.ts`.
3. Add its `commandReview` config fields in `packages/config`, CLI subcommands in
   `apps/cli/src/commands/review.ts`, and local credential check in
   `apps/cli/src/commands/doctor/`.
4. Add a page under `docs/reviewers/` and link it from `docs/README.md`.
