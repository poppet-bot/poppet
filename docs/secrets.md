# Secrets

[Engineering notes](README.md)

Poppet can read named secrets from one 1Password Environment through a service
account. Values never enter `config.json`, the store, logs, prompts, or command
output. MCP servers use them through `{ "secret": "NAME" }` references in stdio
environments, HTTP headers, and OAuth client secrets. See
[MCP](mcp.md#configuration). Provider and Jev API keys use them through
`secrets.apiKeys`, gateway tokens through `secrets.gatewayTokens`, and Bash
commands through `secrets.bash`.

| Module                                  | Owns                                                       |
| --------------------------------------- | ---------------------------------------------------------- |
| `packages/secrets/src/config.ts`        | The `secrets` section schema                               |
| `packages/secrets/src/one-password.ts`  | Running `op environment secret list` and decoding it       |
| `packages/secrets/src/service.ts`       | `SecretStore`, the allowlist, the cache, and token helpers |
| `apps/cli/src/commands/secrets.ts`      | `poppet secrets` commands                                  |
| `apps/cli/src/commands/doctor/local.ts` | The `secrets` doctor check                                 |

## Configuration

```json
"secrets": {
  "onePassword": { "environment": "6ijsqfxvdxlwjcpsx7yrzs3tka", "executable": "/opt/homebrew/bin/op" },
  "names": ["GITHUB_TOKEN", "OPENROUTER_API_KEY"],
  "apiKeys": { "openrouter": "OPENROUTER_API_KEY" },
  "gatewayTokens": { "discord": "DISCORD_TOKEN" },
  "bash": { "GITHUB_TOKEN": { "scheduled": true } }
}
```

- `onePassword.environment` is the Environment's 26-character ID. Names are not
  unique in 1Password, so they are rejected.
- `onePassword.executable` is an optional absolute path to `op`. Without it,
  Poppet runs `op` from `PATH`. The installed service saves only
  `POPPET_DATA_DIR`, so a worker started by launchd or systemd usually needs the
  absolute path.
- `names` lists up to 64 unique environment variable names. Poppet reads only
  these, even when the Environment holds more. Loading `config.json` fails when
  an MCP secret reference names anything else.
- `apiKeys` maps a provider ID, or `jev`, to one of `names`. `onepassword` cannot
  be mapped, because the service account token must exist before Poppet can
  read the Environment.
- `gatewayTokens` maps a gateway token ID to one of `names`. The IDs are
  `discord`, `slack`, `slack-app`, and `telegram`.
- `bash` lists the names Bash may request. Only entries with `scheduled: true`
  are available to scheduled runs.

## API keys

`findApiKey` takes the first key it finds:

1. the provider's `POPPET_*` environment variable;
2. the secret `secrets.apiKeys` maps to the provider;
3. the saved `auth/<provider>.json` file.

A mapped secret that cannot be read fails the request. It does not fall back to
the saved key. Status reports the source as `secret`. The host passes the lookup
to providers as `ProviderEnvironment.readSecret`, so provider packages never see
configuration. The `SecretStore` that serves it reads the service account token
through a key store without that lookup. Doctor reports a mapped key without
contacting 1Password.

## Gateway tokens

When the worker loads a gateway, a token mapped in `secrets.gatewayTokens`
replaces the one saved under `channels/`, and the settings schema still checks
it. Discord and Slack need no `channels/` file when all their tokens are mapped,
because their other settings live in `config.json`. Telegram keeps its chat and
owner in the file, so the file stays required. A mapped token that cannot be read
fails that gateway only. Adapters see the lookup as
`GatewayEnvironment.readSecret`. Setup still saves tokens to `channels/`, and
`worker status` reads the Environment to report configured gateways.

## Bash

No tool returns a secret's value. Bash takes an optional `secrets` argument
naming entries in `secrets.bash`, and sets them as environment variables for
that one command. The tool description lists the available names.

- A name outside `secrets.bash`, or not marked `scheduled` in a scheduled run,
  fails the call before review.
- The reviewer sees the requested names and treats them as credential access.
- After untrusted content enters the run, a reviewer `allow` becomes
  `needs_approval`, so only the owner can approve the command. Gateway
  conversations and the `poppet chat` TUI park the run for approval. `chat send`,
  web chat, and scheduled runs stop.
- Saved approval rules never cover a command with secrets, and its approval
  prompt lists the names without offering an "always allow" rule.
- Values are read after approval, just before the command starts. Every exact
  match in stdout and stderr becomes `[REDACTED]` before the result reaches the
  model, the journal, or a reply. When output is truncated, a trailing fragment
  of at least four characters that starts a secret is redacted too.

Redaction misses encoded or transformed values, such as base64. The review is
the guard against a command that sends a secret somewhere it should not go.

## Service account token

`poppet secrets login` saves the token with hidden input in
`auth/onepassword.json`, like any [API key](configuration.md#api-keys).
`POPPET_OP_SERVICE_ACCOUNT_TOKEN` overrides it for foreground processes.
`logout` removes the saved file and does not revoke the token. Grant the
service account read access to the one Environment Poppet uses.

## Reading

`SecretStore.read(name)` fails for a name outside `names`. Otherwise it runs
`op environment secret list <id> --reveal --format json` (CLI 2.42 or later), with
only `PATH`, `HOME`, and `OP_SERVICE_ACCOUNT_TOKEN` in the child environment.
The token never appears in arguments. Output is limited to 1 MiB and the run to
`timeouts.secretsReadSeconds`. An empty value counts as missing.

The whole Environment is cached in memory for `timeouts.secretsCacheSeconds`,
because service accounts have hourly and daily rate limits. A failed read is not
cached. A failure message quotes the first line of `op`'s stderr through
`quotedProcessDetail`, with secrets replaced by `[REDACTED]`, and never includes
values.

## Commands

| Command                  | Does                                                                    |
| ------------------------ | ----------------------------------------------------------------------- |
| `secrets status`         | Shows the Environment ID, executable, token source, and names. Offline. |
| `secrets login`/`logout` | Saves or removes the service account token                              |

`status` takes `--json` and never prints values. Doctor checks only
that `op` exists and a token is present. It does not contact 1Password.
