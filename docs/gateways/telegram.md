# Telegram

[Engineering notes](../README.md)

`@poppet/gateway-telegram` calls the Bot API through `@effect/chat-telegram` 4.2.0 and
long polls, holding each poll for `timeouts.telegramPollSeconds`, 30 by default. It
needs no public webhook. The library's `TelegramBotApi` makes the calls, keeps the
token out of spans and errors, and classifies failures. `TelegramChat.normalize`
reads messages, and `Chat.post` sends replies. The adapter keeps its own polling
loop for connection status and owns reactions, typing, topics, and approvals, which
the library does not cover. Every call runs once; the gateway owns retries. The
[user guide](https://poppet.bot/docs/gateways/telegram/) covers bot setup. See
[gateways](../gateways.md) for the shared contract.

| Module            | Owns                                                        |
| ----------------- | ----------------------------------------------------------- |
| `registration.ts` | The registration entry                                      |
| `settings.ts`     | `channels/telegram.json` and conversation ID parsing        |
| `setup.ts`        | Interactive setup                                           |
| `probe.ts`        | Read-only `getMe` and `getUpdates` calls that setup uses    |
| `api.ts`          | Schemas for the Bot API results the adapter reads           |
| `approvals.ts`    | HTML approval prompts, inline buttons, and callback queries |
| `adapter.ts`      | Polling, conversations, sends, reactions, and topic naming  |

## Settings

All settings, including the token, live in `channels/telegram.json` with `0600`
permissions. There is no `config.json` section. The home conversation defaults
to the configured chat. API errors are classified without exposing the token.
The `telegram` [gateway token](../secrets.md#gateway-tokens) can come from
1Password, but the file must still exist for the other settings.

## Conversations

The gateway serves one configured chat and one owner.

| Chat                          | Conversation                                                          |
| ----------------------------- | --------------------------------------------------------------------- |
| Private chat with the bot     | The whole chat. Every message is addressed to the bot.                |
| Group or non-forum supergroup | The whole chat. A mention or a reply to the bot starts it.            |
| Forum supergroup              | A mention in General opens a new topic. Each topic is a conversation. |

Conversation IDs are the chat ID, or `<chat-id>:<topic-id>` for a forum topic.
The adapter strips `@BotName` mentions and command suffixes such as
`/status@BotName` before the gateway sees the text, so the shared controls work
unchanged. Approval prompts use HTML formatting with inline **Approve once**,
**Deny**, and (when truncated) **Show details** buttons, removing the buttons on
settlement. Progress shows 👀 while working and 👍 when finished.

## Topic names

The adapter renames the topics it creates. The Bot API cannot read a topic's
name, so the adapter learns names from topics it created and from topic edit
events. After a restart, renaming stops for topics whose names it has not seen
since. An edit by anyone else stops renaming that topic.

## Limits

- Only one `getUpdates` client may run per token, so one worker per token and no
  webhook. While a worker polls the token, setup cannot list recent chats and
  asks for the IDs instead.
- Updates queued on Telegram's side, for up to 24 hours, are processed at start.
  The inbox ignores messages it already accepted.
- Text, captions, and files are read. `download` fetches a file through `getFile`,
  up to the cloud Bot API's 20 MB limit. A photo is read at its largest size.
- Replies are rich messages (`sendRichMessage`) in Markdown, escaped by the
  library. A reply split across several messages can split a code block.
- Telegram has no idempotency key. A send or topic creation with no clear answer
  is uncertain, and a retry can duplicate it.
