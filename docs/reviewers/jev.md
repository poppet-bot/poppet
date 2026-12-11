# Jev

[Engineering notes](../README.md)

`jev` reviews host Bash commands through TypeSafe AI's System One decision API
instead of calling the active chat model. The package is `@poppet/reviewer-jev`.
See [reviewers](../reviewers.md) for the shared `CommandReviewer` contract and
[host commands](../commands.md#review) for the approval flow.

| Module               | Owns                                                              |
| -------------------- | ----------------------------------------------------------------- |
| `src/jev-review.ts`  | `/v1/systemone` client, response validation, and live layer       |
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
(`{ ownerRequest, proposedBashCommand }`), the eight shared questions in `questions`.

## Decision thresholds

The [shared decision policy](../reviewers.md#shared-decision-policy) evaluates
the answers and tags the result with `reviewer: "jev:<model>"`.

## Limits and error handling

- Serialized `state` is capped at 64 KiB before sending; response bodies are
  capped at 64 KiB via `readBoundedText`.
- Requests abort on `timeouts.actionReviewSeconds` and record latency under the
  `command-review` timing stage.
- HTTP `401`/`403`, `429`, other non-OK statuses, timeouts, missing keys, and
  invalid JSON or incomplete probe answers all fail closed with
  `AgentError({ reason: "command-review" })` without exposing upstream response
  bodies or falling back to the chat model.
