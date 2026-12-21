# Command line

[Engineering notes](README.md)

`apps/cli` is the `poppet` command. `cli.ts` assembles the command tree with
`effect/cli`, and each command with supporting modules lives in
`src/commands/<command>/`, with `command.ts` defining its subcommands. `main.ts`
runs the Effect runtime. The [command reference](https://poppet.bot/docs/cli/)
lists every command for users.

## Arguments

- Every command has `--help` and `-h`. Help needs no credentials. Gateway help
  reads configuration to list external adapters. All other help works without
  valid configuration.
- An argument error prints that command's help and exits with a failure.
- The remaining words of a message, memory value, or task prompt are joined with
  spaces, and flags inside that text stay literal. `--` before the text allows a
  leading `--help` or `-h`. Task prompts need `--` before any leading flag-like
  text, and unknown task options are rejected.
- Options such as `--skill`, `--attach`, and `--json` go before free text. After
  it, they are part of the text.
- `poppet --version` prints the compiled release version (`0.0.0-dev` in a local
  source checkout).
- `poppet --completions <bash|zsh|fish>` prints a completion script for
  commands, subcommands, and flags. It covers no saved values and needs no
  configuration.

In interactive `poppet chat`, type `/` for chat commands, `/attach ` for file
and directory paths, or `$` for local skills. Use ↑/↓ to choose, Tab to
complete, and Esc to dismiss.
See [Interactive prompt](chat.md#interactive-prompt) for the keyboard controls.

## Output

`output.ts` prints lists as aligned tables, single records as labelled fields,
and changes as a short confirmation. Times show in the local zone to the minute.
On a terminal, the last table column is cut to the window width. Redirected
output keeps full values. `NO_COLOR` turns off styling.

Commands that report data take `--json` and print the full result with
Unix-millisecond timestamps: `api token` (`create`, `list`, and `revoke`),
`approvals` (`list`, `approve`, `deny`, and `rules list|revoke`),
`config`, `doctor`, `provider status` and
`models`, `review status` and `review jev status`, `secrets status`, `chat rename`, `delete`, `prune`, `search`, `sessions`, and `show`,
`skills list` and `show`, every `memory`, `lists`, `todo`, `reminders` and `tasks` command, `mcp servers` and `tools`, `store status`, `update` (including `--check` and
`rollback`), and `worker status`. Commands that stream answers,
prompt for input, or confirm a setup step print text only. Chat streams the
answer to stdout and IDs to stderr. See [chat](chat.md#command-output).

## Routing

`runtime.ts` builds only the layers a command needs. Commands that use stored
data go to the worker when it owns the data directory, and run locally
otherwise. They fall back to local only when the socket is absent or refuses the
connection. See [socket transport](worker.md#socket-transport).

| Command group                                                                                              | Needs a model | Opens the store | Uses the worker |
| ---------------------------------------------------------------------------------------------------------- | ------------- | --------------- | --------------- |
| `--help`, `--version`, `config`, `skills`, `provider`, `review`, `secrets`, `gateway <id> setup`, `update` | No            | No              | No              |
| `chat new`, `chat send`, `chat`                                                                            | Yes           | Yes             | Yes             |
| `chat sessions`, `show`, `search`, `rename`, `delete`, `prune`                                             | No            | Yes             | Yes             |
| `memory`, `lists`, `todo`, `reminders`, `store status`, `approvals`, `api token`                           | No            | Yes             | Yes             |
| `tasks`                                                                                                    | No            | Yes             | Yes             |
| `mcp servers`, `mcp tools`                                                                                 | No            | No              | Yes             |
| `mcp add`, `allow`, `deny`, `remove`, `login`, `logout`                                                    | No            | No              | No              |
| `doctor`                                                                                                   | No            | Never           | For saved work  |
| `worker run`                                                                                               | Per run       | Owns it         | Is the worker   |

`memory history` and `memory revert` need a running worker. Provider commands
take a provider name or `--provider <id>` and default to `provider` in
`config.json`, without changing the configured inference provider. API-key login
always prompts with hidden input, even when the environment holds a key.

## Setup

Run `poppet setup` in an interactive terminal to connect a provider and choose a
model. After saving, run `poppet chat` to start chatting. Messaging gateways and
the background worker are optional for terminal chat.

When `config.json` already has a model, `poppet setup` lets you revisit the
provider and model, model, messaging gateways, or background worker, run every
step, or keep the current setup. `poppet setup provider`, `poppet setup model`,
`poppet setup gateways`, and `poppet setup worker` each open their own step
directly. `poppet setup model` skips provider selection and sign-in prompts to
choose and optionally test a model for the configured provider. To use a
messaging gateway, connect it with `poppet setup gateways` and start the worker
with `poppet setup worker`.

The provider step reuses saved choices, offers to reconnect an existing provider,
and lists that provider's models. It then offers the provider's verification
request for the chosen model. If the request fails, the owner can keep the model
or choose another. A failed sign-in or model list offers a retry, another
provider, or quitting. The gateway step lists the gateways that have a
`promptSetup` in one multi-select, with configured gateways selected, and prompts
for each selected one. Each gateway asks for its token first and checks it with a
read-only platform call. Discord then suggests the application owner as the
owner, and lists the bot's servers and their text channels. Slack takes the
workspace from the bot token, checks the app token, and lists the channels the
bot belongs to. Telegram reads the bot's queued updates without confirming them,
so the worker still answers them later, and offers the people who messaged the
bot privately as the owner and the owner's private chat or a group as the chat.
A group asks for a home conversation, defaulting to the whole chat. Every list
has an option to type an ID. When a check rejects a
token, setup offers to enter it again, continue with typed IDs, or skip that
gateway and keep its saved settings. The review marks a gateway whose check failed as
not checked. Leaving a configured gateway unselected asks whether to
remove its settings and tokens, and keeps them unless confirmed. When two or more
gateways stay configured, setup asks for the
[home gateway](configuration.md#home-gateway), and it clears a saved home
gateway that the step removes. A saved home gateway from `gatewayPackages` is
offered as an option to keep. Saved gateway settings that cannot be read show as
unreadable and do not stop the other steps; selecting that gateway replaces
them, and leaving it unselected offers to remove them. Token input
shows asterisks. If the provider's key comes from the environment, setup still
asks for one and saves it for the background worker.

Before saving, setup shows a review of the provider, model, and each gateway's
pending change, with tokens shown only as replaced or kept. The owner can save,
redo the provider or gateway step, or cancel without saving. Redoing the gateway
step starts again from the saved settings. Saves happen in order: authentication
at once, then the provider and model, then each gateway. Cancelling or a later
failure keeps completed saves and reports them. Setup preserves other `config.json`
settings, never overwrites invalid configuration, and runs inference only for
the offered test request.

The worker step offers to install, start, or restart the worker on macOS and
Linux with systemd. A restart can interrupt active runs. When Linux has no
`systemctl` or systemd user session, the step gives the foreground command
`poppet worker run`. Use the worker step after saving provider or gateway
changes to restart an existing worker with the new settings.

After the worker step or choosing to keep the current setup, setup runs the
[doctor](doctor.md) checks and lists findings that need attention. A worker that
has just started can take a moment to respond. Run `poppet doctor` for the full
report at any time.

## Updates and rollback

Standalone `poppet` binaries can update themselves from GitHub Releases on
`poppet-bot/poppet` with `poppet update`. Source checkouts linked with `bun link`
can run `poppet update --check`, but self-update and rollback require a packaged
binary.

- `poppet update --check` compares the current version against GitHub Releases
  for the host target (`darwin-arm64`, `linux-x64-glibc`, `linux-arm64-glibc`,
  or `linux-arm64-musl`) and reports whether a rollback snapshot is saved.
- `poppet update` installs the latest stable release (`vX.Y.Z`). Pass `--pre` to
  include prereleases (`vX.Y.Z-*`), or `--version <tag>` to install a specific
  release. Installations already running a prerelease follow prereleases until a
  newer stable release is published.
- Before swapping the executable, Poppet verifies the archive against
  `SHA256SUMS`, extracts the binary next to the current executable, runs a
  `--version` smoke check, saves the single previous binary and a SQLite store
  snapshot under `<POPPET_DATA_DIR>/updates/previous/`, and stops an active
  background worker unless `--no-restart` is set.
- After atomically replacing the executable, an active background worker is
  restarted and checked. If startup fails, Poppet automatically restores the
  previous binary (and store snapshot if migrations ran) and restarts the worker.
- `poppet update rollback` restores the saved previous binary and restarts the
  worker if it was active. If no database migrations ran after the update, the
  live store is left untouched; if a newer version migrated the store forward,
  rollback refuses until `--restore-store` is passed, saving a copy of the newer
  store aside before restoring the pre-update snapshot.
