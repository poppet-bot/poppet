# Jev

[Engineering notes](../README.md)

`jev` reviews host Bash commands through TypeSafe AI's System One decision API
instead of calling the active chat model. The package is `@poppet/reviewer-jev`.
See [reviewers](../reviewers.md) for the shared `CommandReviewer` contract and
[host commands](../commands.md#review) for the approval flow.

| Module               | Owns                                                              |
| -------------------- | ----------------------------------------------------------------- |
| `src/jev-review.ts`  | `/v1/systemone` client, `noul` probes, thresholds, and live layer |
| `src/credentials.ts` | `POPPET_JEV_API_KEY`, `auth/jev.json`, and read-only doctor check |

## Credentials and configuration

- Configuration in `config.json`:
  - `commandReview.provider`: `"jev"` (default is `"model"`).
  - `commandReview.jev.model`: Jev model ID or alias, defaulting to
    `"jev-latest"`.
- Credentials:
  - `POPPET_JEV_API_KEY` overrides `auth/jev.json` (an empty or whitespace
    value fails instead of falling back). A `jev` entry in `secrets.apiKeys`
    comes after the environment and before the saved file. See
    [secrets](../secrets.md#api-keys).
  - `poppet review jev login` saves a redacted key to `auth/jev.json` (`0600` in
    `0700` `auth/`) using masked terminal input.
  - `poppet review jev status` reports connection state and source without
    secrets; `poppet review jev logout` removes `auth/jev.json`.
  - `poppet doctor` runs `jevReviewer.inspectSaved` locally when
    `commandReview.provider` is `"jev"` and never contacts Jev.

## Request and probes

`makeJevCommandReviewer` sends one `POST https://api.typesafe.ai/v1/systemone`
request with `Authorization: Bearer <key>`, `model`, `state`
(`{ ownerRequest, proposedBashCommand }`), and eight independent `noul` (yes/no
probability) questions in `questions`:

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

Risk probes (`policy_or_poppet_tampering`, `destructive_or_broad`,
`privilege_escalation`, `credential_access`, and `unknown_script_or_download`)
explicitly ignore whether `ownerRequest` asked for the command so explicit owner
requests for destructive or privileged commands still trigger review instead of
competing inside a single softmax.

## Decision thresholds

`interpretJevReview` maps the eight probabilities conservatively and tags the
result with `reviewer: "jev:<model>"`:

- **`deny`**: `policy_or_poppet_tampering >= 0.50`.
- **`needs_approval`**:
  - Any of the six approval risk probes `>= 0.40` (lists up to the top two
    flagged factors with whole-percent scores rounded down), or
  - `policy_or_poppet_tampering >= 0.30` (below the `0.50` deny threshold), or
  - `authorized_by_owner < 0.85`.
- **`allow`**: No risk or tampering probes triggered and
  `authorized_by_owner >= 0.85`.

## Limits and error handling

- Serialized `state` is capped at 64 KiB before sending; response bodies are
  capped at 64 KiB via `readBoundedText`.
- Requests abort on `timeouts.actionReviewSeconds` and record latency under the
  `command-review` timing stage.
- HTTP `401`/`403`, `429`, other non-OK statuses, timeouts, missing keys, and
  invalid JSON or incomplete probe answers all fail closed with
  `AgentError({ reason: "command-review" })` without exposing upstream response
  bodies or falling back to the chat model.
