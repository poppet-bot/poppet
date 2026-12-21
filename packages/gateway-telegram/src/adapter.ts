import { TelegramBotApi, TelegramChat } from "@effect/chat-telegram";
import { GatewayAdapter, GatewayError } from "@poppet/gateway";
import type { ApprovalAction, ApprovalPrompt, IncomingMessage } from "@poppet/gateway";
import { timeoutSeconds } from "@poppet/io";
import {
  Deferred,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Queue,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { Chat as ChatRouter, ChatMessage } from "effect/chat";
import type { ChatError } from "effect/chat";
import { FetchHttpClient } from "effect/http";

import {
  CallbackQuery,
  Chat,
  ChatMember,
  Done,
  Edited,
  fetchFrom,
  ForumTopic,
  Me,
  MessageExtras,
  Sent,
  TopicEvent,
  Updates,
} from "#src/api";
import type { Fetch } from "#src/api";
import {
  approvalCallback,
  approvalDetailsHtml,
  approvalHtml,
  approvalMarkup,
  settledMarkup,
  telegramSettlementHtml,
} from "#src/approvals";
import { ConversationId } from "#src/settings";
import type { TelegramSettings } from "#src/settings";

const withTopic = (params: { [key: string]: Schema.Json }, threadId: number | null) => {
  if (threadId !== null) {
    params["message_thread_id"] = threadId;
  }

  return params;
};

const conflict = (reason: ChatError.ChatErrorReason) =>
  Predicate.isTagged(reason, "InvalidRequest") && reason.detail === "conflict";

const failureMessage = (reason: ChatError.ChatErrorReason) =>
  Match.value(reason).pipe(
    Match.tag(
      "Unauthenticated",
      () => "Telegram rejected the bot token. Run gateway telegram setup again.",
    ),
    Match.tag("RateLimited", () => "Telegram rate limit reached; retrying later."),
    Match.tag(
      "Transport",
      () => "Telegram operation failed. Check the network connection to api.telegram.org.",
    ),
    Match.when(
      conflict,
      () =>
        "Another client or a webhook is receiving updates for this bot. Stop it or delete the webhook.",
    ),
    Match.orElse(
      () => "Telegram operation failed. Check the bot's chat membership and topic permissions.",
    ),
  );

// Writes fail `uncertain` once the request may have landed; the Bot API has no idempotency key.
const telegramFailure = (error: ChatError.ChatError) =>
  new GatewayError({
    reason:
      Predicate.isTagged(error.reason, "RateLimited") ||
      conflict(error.reason) ||
      error.retry === "retry"
        ? "unavailable"
        : error.retry === "uncertain"
          ? "uncertain"
          : "permission",
    message: failureMessage(error.reason),
    retryAfterMs: error.retryAfter === undefined ? 0 : Duration.toMillis(error.retryAfter),
  });

// `target`, `authorize` and `knownName` throw only GatewayError.
const thrown = (cause: unknown) =>
  cause instanceof GatewayError
    ? cause
    : new GatewayError({ reason: "permission", message: "Telegram operation failed." });

const timedOut = (write: boolean) =>
  new GatewayError({
    reason: write ? "uncertain" : "unavailable",
    message: "Telegram operation failed. Check the network connection to api.telegram.org.",
  });

const attachmentName = (attachment: ChatMessage.Attachment) =>
  attachment.name ??
  (attachment.contentType === undefined
    ? "photo.jpg"
    : `file.${attachment.contentType.split("/").at(-1)}`);

// Telegram limits topic names to 128 characters; never cut an astral character to meet it.
const topicName = (title: string) => {
  let name = "";

  for (const character of title.trim()) {
    if (name.length + character.length > 128) {
      break;
    }

    name += character;
  }

  return name || "New conversation";
};

const reactions = { working: "👀", completed: "👍" } as const;

const platformLayer = (settings: TelegramSettings, fetcher: Fetch) =>
  TelegramChat.layer({ token: settings.token }).pipe(
    Layer.provideMerge(ChatRouter.layer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFrom(fetcher))),
    // The only failure is a token without a bot ID, which the settings schema already refuses.
    Layer.orDie,
  );

export const telegramAdapterLayer = (
  settings: TelegramSettings,
  fetcher: Fetch = (input, init) =>
    fetch(input, { ...init, redirect: init.redirect === "manual" ? "manual" : "error" }),
) =>
  Layer.effect(
    GatewayAdapter,
    Effect.gen(function* () {
      const requestSeconds = yield* timeoutSeconds("gatewayRequestSeconds");
      const retrySeconds = yield* timeoutSeconds("gatewayRetrySeconds");
      const pollSeconds = yield* timeoutSeconds("telegramPollSeconds");
      const api = yield* TelegramBotApi.TelegramBotApi;
      const chat = yield* ChatRouter.Chat;
      const chatId = Number(settings.chatId);
      const messages = yield* Queue.make<IncomingMessage>({ capacity: 64, strategy: "dropping" });
      const actions = yield* Queue.make<ApprovalAction>({ capacity: 64, strategy: "dropping" });
      const callbacks = yield* Queue.make<CallbackQuery>({ capacity: 64, strategy: "dropping" });
      const nameChanges = yield* Queue.make<string>({ capacity: 64, strategy: "dropping" });
      const prompts = new Map<string, ApprovalPrompt>();
      // The Bot API cannot read a topic's name, so names come from service messages and our edits.
      const topicNames = new Map<string, string>();
      const identity = yield* Deferred.make<string>();
      let bot: { readonly id: number; readonly username: string } | null = null;
      let connected = false;
      let connectionError: string | null = null;
      let dropped = 0;
      let offset = 0;

      const topic = (threadId: number) => `${settings.chatId}:${threadId}`;

      // Gateway retries replace the client's own, so every call runs once and is bounded here.
      const request = <S extends Schema.ConstraintDecoder<unknown>>(
        method: string,
        params: Schema.JsonObject,
        schema: S,
        write = false,
        timeout = Duration.seconds(requestSeconds),
      ) =>
        api.call(method, params, { write, retry: false }).pipe(
          Effect.mapError(telegramFailure),
          Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(timedOut(write)) }),
          Effect.flatMap((result) =>
            Schema.decodeUnknownEffect(schema)(result).pipe(Effect.mapError(() => timedOut(write))),
          ),
        );

      const requireReady = () => {
        if (bot === null) {
          throw new GatewayError({ reason: "unavailable", message: "Telegram is disconnected." });
        }

        return bot;
      };

      // The topic ID within the configured chat, null for the chat itself, or a permission failure.
      const target = (conversationId: string) => {
        if (Schema.is(ConversationId)(conversationId)) {
          if (conversationId === settings.chatId) {
            return null;
          }

          if (conversationId.startsWith(`${settings.chatId}:`)) {
            return Number(conversationId.slice(settings.chatId.length + 1));
          }
        }

        throw new GatewayError({
          reason: "permission",
          message: "Choose the configured Telegram chat or one of its forum topics.",
        });
      };

      // Topic names arrive only as service messages, which the normaliser leaves out.
      const topicEvent = (update: (typeof Updates.Type)[number]) => {
        const message = Schema.decodeUnknownOption(TopicEvent)(update.message);

        if (Option.isNone(message) || message.value.chat.id !== chatId) {
          return;
        }

        const {
          message_thread_id: threadId,
          forum_topic_created,
          forum_topic_edited,
        } = message.value;

        const named = forum_topic_created?.name ?? forum_topic_edited?.name;

        if (named === undefined) {
          return;
        }

        const id = topic(threadId);
        const previous = topicNames.get(id);
        topicNames.set(id, named);

        if (forum_topic_edited !== undefined && previous !== named) {
          Queue.offerUnsafe(nameChanges, id);
        }
      };

      const incoming = (update: (typeof Updates.Type)[number]) => {
        if (bot === null) {
          return;
        }

        const [event] = TelegramChat.normalize(update, {
          botId: String(bot.id),
          botUsername: bot.username,
        });

        if (event === undefined || !Predicate.isTagged(event, "MessageCreated")) {
          return topicEvent(update);
        }

        const { message } = event;
        const at = Option.getOrUndefined(TelegramChat.parts(event.thread));
        const extras = Schema.decodeUnknownOption(MessageExtras)(message.raw);

        if (
          at?.chatId !== settings.chatId ||
          message.author.id !== settings.ownerId ||
          message.author.isBot ||
          Option.isNone(extras) ||
          extras.value.via_bot !== undefined
        ) {
          return;
        }

        const command = new RegExp(`^/\\w+@${bot.username}\\b`, "i");

        const mentioned =
          event.kind === "direct" ||
          ChatMessage.mentionsSelf(message) ||
          ChatMessage.repliesToSelf(message) ||
          command.test(message.text);

        const text = message.text.replaceAll(new RegExp(`@${bot.username}\\b`, "gi"), "").trim();

        const attachments = message.attachments.slice(0, 10).map((attachment) => ({
          id: attachment.id,
          name: attachmentName(attachment),
          ref: attachment.id,
          ...(attachment.size !== undefined && { size: attachment.size }),
        }));

        if ((!text && attachments.length === 0) || text.length > 8192) {
          return;
        }

        const conversationId =
          at.messageThreadId !== undefined
            ? topic(Number(at.messageThreadId))
            : extras.value.chat.is_forum === true
              ? null
              : settings.chatId;

        if (
          !Queue.offerUnsafe(messages, {
            messageId: message.id,
            ...(extras.value.reply_to_message &&
              !extras.value.reply_to_message.forum_topic_created && {
                replyTo: String(extras.value.reply_to_message.message_id),
              }),
            scopeId: settings.chatId,
            parentId: settings.chatId,
            conversationId,
            senderId: settings.ownerId,
            text,
            mentioned,
            ...(attachments.length > 0 && { attachments }),
          })
        ) {
          dropped++;
        }
      };

      const reportError = (error: GatewayError) =>
        Effect.sync(() => {
          connectionError = error.message;
        });

      const login = request("getMe", {}, Me).pipe(
        Effect.tapError(reportError),
        Effect.retry(Schedule.spaced(Duration.seconds(retrySeconds))),
        Effect.tap((me) =>
          Effect.sync(() => {
            bot = { id: me.id, username: me.username };
            Deferred.doneUnsafe(identity, Effect.succeed(String(me.id)));
          }),
        ),
      );

      // Each request confirms every update before its offset, so redelivery follows only a restart.
      const poll = Effect.suspend(() =>
        request(
          "getUpdates",
          { offset, timeout: pollSeconds, allowed_updates: ["message", "callback_query"] },
          Updates,
          false,
          Duration.seconds(pollSeconds + requestSeconds),
        ),
      ).pipe(
        Effect.tap((updates) =>
          Effect.sync(() => {
            connected = true;
            connectionError = null;

            for (const update of updates) {
              offset = Math.max(offset, update.update_id + 1);
              incoming(update);

              const query = Schema.decodeUnknownOption(CallbackQuery)(update.callback_query);

              if (Option.isSome(query) && !Queue.offerUnsafe(callbacks, query.value)) {
                dropped++;
              }
            }
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            connected = false;
            yield* reportError(error);
            yield* Effect.sleep(Math.max(error.retryAfterMs ?? 0, 5000));
          }),
        ),
      );

      yield* login.pipe(Effect.andThen(Effect.forever(poll)), Effect.forkScoped);

      const answerCallback = (queryId: string, text: string, showAlert = false) =>
        request(
          "answerCallbackQuery",
          {
            callback_query_id: queryId,
            text: text.slice(0, 200),
            ...(showAlert && { show_alert: true }),
          },
          Done,
        ).pipe(Effect.asVoid);

      const handleCallback = (query: CallbackQuery) =>
        Effect.gen(function* () {
          if (bot === null) {
            return;
          }

          const click = approvalCallback(query, settings, bot.id);

          if (click.kind === "ignored") {
            return;
          }

          if (click.kind === "rejected") {
            yield* answerCallback(
              click.queryId,
              "Only the configured owner can answer this approval.",
              true,
            );

            return;
          }

          if (click.kind === "details") {
            const saved = prompts.get(click.requestId);

            if (!saved) {
              yield* answerCallback(
                click.queryId,
                "Full details are no longer available for this approval.",
                true,
              );

              return;
            }

            yield* answerCallback(click.queryId, "Showing full payload.");

            for (const part of approvalDetailsHtml(saved.canonicalPayload)) {
              yield* request(
                "sendMessage",
                withTopic(
                  {
                    chat_id: chatId,
                    text: part,
                    parse_mode: "HTML",
                    link_preview_options: { is_disabled: true },
                  },
                  click.threadId,
                ),
                Sent,
                true,
              );
            }

            return;
          }

          const reply = (text: string) => answerCallback(click.queryId, text);

          if (
            !Queue.offerUnsafe(actions, {
              requestId: click.requestId,
              decision: click.decision,
              source: click.source,
              reply,
            })
          ) {
            yield* reply("Poppet is busy. Try this approval again before it expires.");
          }
        }).pipe(Effect.catch(() => Effect.void));

      yield* Stream.fromQueue(callbacks).pipe(Stream.runForEach(handleCallback), Effect.forkScoped);

      const authorize = (message: IncomingMessage) => {
        if (
          message.scopeId !== settings.chatId ||
          message.parentId !== settings.chatId ||
          message.senderId !== settings.ownerId
        ) {
          throw new GatewayError({
            reason: "permission",
            message: "This Telegram message is outside the configured chat or owner.",
          });
        }
      };

      // Topics require a forum; group chats also require the bot to be able to post.
      const checkChat = (inTopic: boolean) =>
        Effect.gen(function* () {
          const botId = requireReady().id;

          if (settings.chatId === settings.ownerId && !inTopic) {
            return;
          }

          const chat = yield* request("getChat", { chat_id: chatId }, Chat);

          const member = yield* request(
            "getChatMember",
            { chat_id: chatId, user_id: botId },
            ChatMember,
          );

          if (
            (inTopic && chat.is_forum !== true) ||
            member.status === "left" ||
            member.status === "kicked" ||
            member.can_send_messages === false
          ) {
            return yield* Effect.fail(
              new GatewayError({
                reason: "permission",
                message: "The bot cannot post in this Telegram chat or topic.",
              }),
            );
          }
        });

      const checkAccess = (message: IncomingMessage, conversationId: string) =>
        Effect.try({
          try: () => {
            authorize(message);

            return target(conversationId);
          },
          catch: thrown,
        }).pipe(
          Effect.flatMap((threadId) => checkChat(threadId !== null)),
          Effect.tapError(reportError),
        );

      const conversation = (message: IncomingMessage, title: string) =>
        Effect.gen(function* () {
          if (message.conversationId !== null) {
            return { id: message.conversationId, managedName: null };
          }

          yield* Effect.try({ try: () => authorize(message), catch: thrown });
          yield* checkChat(true);

          // Without an idempotency key, a lost acknowledgement may leave an extra topic behind.
          const created = yield* request(
            "createForumTopic",
            { chat_id: chatId, name: topicName(title) },
            ForumTopic,
            true,
          );

          const id = topic(created.message_thread_id);
          topicNames.set(id, created.name);

          return { id, managedName: created.name };
        }).pipe(Effect.tapError(reportError));

      const knownName = (id: string) => {
        const name = topicNames.get(id);

        if (name === undefined) {
          throw new GatewayError({
            reason: "unavailable",
            message: "Telegram has not reported this topic's name since the worker started.",
          });
        }

        return name;
      };

      return {
        id: "telegram",
        accountId: Deferred.await(identity),
        policy: {
          ownerId: settings.ownerId,
          scopeId: settings.chatId,
        },
        homeConversationId: settings.homeConversationId,
        messages: Stream.fromQueue(messages),
        textLimit: 4096,
        status: Effect.sync(() => ({
          adapter: "telegram",
          account: bot === null ? null : String(bot.id),
          connected,
          error: connectionError,
          dropped,
        })),
        checkAccess,
        destination: (conversationId) =>
          Effect.try({ try: () => target(conversationId), catch: thrown }).pipe(
            Effect.flatMap((threadId) => checkChat(threadId !== null)),
            Effect.as(settings.chatId),
          ),
        mark: (message, state) =>
          Effect.try({ try: () => authorize(message), catch: thrown }).pipe(
            Effect.andThen(
              request(
                "setMessageReaction",
                {
                  chat_id: chatId,
                  message_id: Number(message.messageId),
                  reaction: state === "stopped" ? [] : [{ type: "emoji", emoji: reactions[state] }],
                },
                Done,
              ),
            ),
            Effect.asVoid,
          ),
        typing: (conversationId) =>
          Effect.try({ try: () => target(conversationId), catch: thrown }).pipe(
            Effect.flatMap((threadId) =>
              request(
                "sendChatAction",
                withTopic({ chat_id: chatId, action: "typing" }, threadId),
                Done,
              ),
            ),
            Effect.asVoid,
          ),
        naming: {
          sanitize: topicName,
          conversation,
          changes: Stream.fromQueue(nameChanges),
          current: (message, id) =>
            checkAccess(message, id).pipe(
              Effect.andThen(Effect.try({ try: () => knownName(id), catch: thrown })),
            ),
          rename: (message, id, expected, title) =>
            checkAccess(message, id).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  const threadId = yield* Effect.try({
                    try: () => target(id),
                    catch: thrown,
                  });

                  const current = yield* Effect.try({
                    try: () => knownName(id),
                    catch: thrown,
                  });

                  if (threadId === null || current !== expected) {
                    return null;
                  }

                  const name = topicName(title);

                  yield* request(
                    "editForumTopic",
                    { chat_id: chatId, message_thread_id: threadId, name },
                    Done,
                    true,
                  );

                  topicNames.set(id, name);

                  return name;
                }),
              ),
            ),
        },
        // Telegram has no idempotency key, so the nonce cannot prevent a duplicate after a lost reply.
        send: (conversationId, text) =>
          Effect.try({ try: () => target(conversationId), catch: thrown }).pipe(
            Effect.flatMap((threadId) =>
              chat
                .post(TelegramChat.thread(settings.chatId, threadId ?? undefined), {
                  markdown: text,
                })
                .pipe(
                  ChatRouter.withoutRetries,
                  Effect.mapError(telegramFailure),
                  Effect.timeoutOrElse({
                    duration: Duration.seconds(requestSeconds),
                    orElse: () => Effect.fail(timedOut(true)),
                  }),
                ),
            ),
            Effect.map((posted) => posted.id),
          ),
        download: (attachment, maxBytes) =>
          chat
            .download(
              TelegramChat.thread(settings.chatId),
              {
                id: attachment.ref,
                ...(attachment.size !== undefined && { size: attachment.size }),
              },
              { maxBytes },
            )
            .pipe(
              Stream.mkUint8Array,
              ChatRouter.withoutRetries,
              Effect.mapError((error) =>
                Predicate.isTagged(error.reason, "TooLarge")
                  ? new GatewayError({
                      reason: "permission",
                      message: `the file is larger than ${Math.round(Math.min(maxBytes, 20 * 1024 * 1024) / 1024)} KiB.`,
                    })
                  : telegramFailure(error),
              ),
            ),
        approvals: {
          actions: Stream.fromQueue(actions),
          send: (conversationId, prompt) =>
            Effect.try({ try: () => target(conversationId), catch: thrown }).pipe(
              Effect.flatMap((threadId) =>
                request(
                  "sendMessage",
                  withTopic(
                    {
                      chat_id: chatId,
                      text: approvalHtml(prompt),
                      parse_mode: "HTML",
                      reply_markup: approvalMarkup(
                        prompt.requestId,
                        prompt.truncated,
                        prompt.alwaysAllow !== undefined,
                      ),
                      link_preview_options: { is_disabled: true },
                    },
                    threadId,
                  ),
                  Sent,
                  true,
                ),
              ),
              Effect.tap(() =>
                Effect.sync(() => {
                  prompts.set(prompt.requestId, prompt);
                }),
              ),
              Effect.map((sent) => String(sent.message_id)),
            ),
          update: (_conversationId, messageId, requestId, state, settlement) =>
            Effect.gen(function* () {
              const saved = prompts.get(requestId);
              prompts.delete(requestId);

              const text = saved
                ? approvalHtml(saved, { state, ...(settlement && { settlement }) })
                : telegramSettlementHtml(state, settlement);

              yield* request(
                "editMessageText",
                {
                  chat_id: chatId,
                  message_id: Number(messageId),
                  text,
                  parse_mode: "HTML",
                  reply_markup: settledMarkup,
                  link_preview_options: { is_disabled: true },
                },
                Edited,
                true,
              );
            }),
        },
      } satisfies GatewayAdapter["Service"];
    }),
  ).pipe(Layer.provide(platformLayer(settings, fetcher)));
