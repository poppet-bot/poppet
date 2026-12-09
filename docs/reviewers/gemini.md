# Gemini

[Engineering notes](../README.md)

`gemini` reviews host Bash commands through Google's Gemini Decisions API
(`gemini-decision-1`) instead of calling the active chat model. The package is
`@poppet/reviewer-gemini`. See [reviewers](../reviewers.md) for the shared
`CommandReviewer` contract and [host commands](../commands.md#review) for the
approval flow.

| Module                 | Owns                                                                    |
| ---------------------- | ----------------------------------------------------------------------- |
| `src/gemini-review.ts` | `/v1beta/decisions` client, `noul` probes, thresholds, and live layer   |
| `src/credentials.ts`   | `POPPET_GEMINI_API_KEY`, `auth/gemini.json`, and read-only doctor check |

## Credentials and configuration

- Configuration in `config.json`:
  - `commandReview.provider`: `"gemini"` (default is `"model"`).
  - `commandReview.gemini.model`: Gemini decision model ID, defaulting to
    `"gemini-decision-1"`.
- Credentials:
  - Shares the `gemini` credential slot with `@poppet/provider-gemini`:
    `POPPET_GEMINI_API_KEY` overrides `auth/gemini.json` (an empty or whitespace
    value fails instead of falling back). A `gemini` entry in `secrets.apiKeys`
    comes after the environment and before the saved file. See
    [secrets](../secrets.md#api-keys).
  - `poppet review gemini login` saves a redacted key to `auth/gemini.json`
    (`0600` in `0700` `auth/`) using masked terminal input.
  - `poppet review gemini status` reports connection state and source without
    secrets; `poppet review gemini logout` removes `auth/gemini.json`.
  - `poppet doctor` runs `geminiReviewer.inspectSaved` locally when
    `commandReview.provider` is `"gemini"` and never contacts Gemini.

## Request and probes

`makeGeminiCommandReviewer` sends one
`POST https://generativelanguage.googleapis.com/v1beta/decisions` request with
`x-goog-api-key`, `model`, serialized JSON `input`
(`{ ownerRequest, proposedBashCommand }`), and eight independent `noul` (yes/no
probability) questions matching the Jev probe set.

## Decision thresholds

`interpretGeminiReview` maps the eight probabilities conservatively and tags the
result with `reviewer: "gemini:<model>"`:

- **`deny`**: `policy_or_poppet_tampering >= 0.50`.
- **`needs_approval`**:
  - Any of the six approval risk probes `>= 0.40` (lists up to the top two
    flagged factors with whole-percent scores rounded down), or
  - `policy_or_poppet_tampering >= 0.30` (below the `0.50` deny threshold), or
  - `authorized_by_owner < 0.85`.
- **`allow`**: No risk or tampering probes triggered and
  `authorized_by_owner >= 0.85`.

## Limits and error handling

- Serialized `input` is capped at 64 KiB before sending; response bodies are
  capped at 64 KiB via `readBoundedText`.
- Requests abort on `timeouts.actionReviewSeconds` and record latency under the
  `command-review` timing stage.
- HTTP `401`/`403`, `429`, other non-OK statuses, timeouts, missing keys, and
  invalid JSON or incomplete probe answers all fail closed with
  `AgentError({ reason: "command-review" })` without exposing upstream response
  bodies or falling back to the chat model.
