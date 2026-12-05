import { TelegramBotApi } from "@effect/chat-telegram";
import { GatewayError, GatewayFetch } from "@poppet/gateway";
import { limit, timeoutOrFail } from "@poppet/io";
import type { Redacted } from "effect";
import { Effect, Match, Predicate, Schema } from "effect";
import { ChatError } from "effect/chat";
import { FetchHttpClient } from "effect/http";

import { fetchFrom, Me } from "#src/api";

const failure = (error: ChatError.ChatError | null) =>
  Match.value(error?.reason ?? null).pipe(
    Match.tag(
      "Unauthenticated",
      () => new GatewayError({ reason: "permission", message: "Telegram rejected the bot token." }),
    ),
    Match.orElse(
      (reason) =>
        new GatewayError({
          reason: "unavailable",
          message:
            reason === null || Predicate.isTagged(reason, "Transport")
              ? "Telegram could not be reached."
              : Predicate.isTagged(reason, "InvalidRequest") && reason.detail === "conflict"
                ? "Another client is reading this bot's updates, such as a running worker or a webhook, so setup cannot see recent messages."
                : "Telegram refused the request.",
        }),
    ),
  );

const Sender = Schema.Struct({
  id: Schema.Number,
  is_bot: Schema.Boolean,
  username: Schema.optionalKey(Schema.String),
  first_name: Schema.optionalKey(Schema.String),
});

const SeenChat = Schema.Struct({
  id: Schema.Number,
  type: Schema.String,
  title: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
  first_name: Schema.optionalKey(Schema.String),
});

const Seen = Schema.Struct({
  message: Schema.optionalKey(Schema.Struct({ chat: SeenChat, from: Schema.optionalKey(Sender) })),
  my_chat_member: Schema.optionalKey(Schema.Struct({ chat: SeenChat, from: Sender })),
});

const isSeen = Schema.is(Seen);

const label = (named: { username?: string; first_name?: string; title?: string }) =>
  named.title ?? (named.username === undefined ? named.first_name : `@${named.username}`) ?? "";

export interface Found {
  readonly id: string;
  readonly name: string;
}

/** Read-only Bot API calls that setup uses to check a token and offer IDs. */
export const telegramProbe = (token: Redacted.Redacted<string>) => {
  const call = <S extends Schema.ConstraintDecoder<unknown>>(
    method: string,
    params: Schema.JsonObject,
    schema: S,
  ) =>
    Effect.gen(function* () {
      const api = yield* TelegramBotApi.make({ token });
      const result = yield* api.call(method, params, { retry: false });

      return yield* Schema.decodeUnknownEffect(schema)(result);
    }).pipe(
      Effect.mapError((error) => failure(ChatError.isChatError(error) ? error : null)),
      timeoutOrFail("gatewayRequestSeconds", () => failure(null)),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideServiceEffect(
        FetchHttpClient.Fetch,
        Effect.gen(function* () {
          return fetchFrom(yield* GatewayFetch);
        }),
      ),
    );

  return {
    bot: call("getMe", {}, Me),
    /**
     * Lists people and chats from updates still queued for the bot. Without an
     * offset this confirms nothing, so the worker still receives them later.
     */
    recent: Effect.flatMap(limit("telegramProbeUpdates"), (count) =>
      call("getUpdates", { timeout: 0, limit: count }, Schema.Array(Schema.Unknown)),
    ).pipe(
      Effect.map((updates) => {
        const people = new Map<string, Found>();
        const chats = new Map<string, Found & { readonly private: boolean }>();

        for (const update of updates.filter(isSeen)) {
          const seen = update.message ?? update.my_chat_member;

          if (seen === undefined) {
            continue;
          }

          const { chat, from } = seen;

          if (from !== undefined && !from.is_bot && chat.type === "private") {
            people.set(String(from.id), { id: String(from.id), name: label(from) });
          }

          if (chat.type === "private" || chat.type === "group" || chat.type === "supergroup") {
            chats.set(String(chat.id), {
              id: String(chat.id),
              name: chat.type === "private" ? `Private chat with ${label(chat)}` : label(chat),
              private: chat.type === "private",
            });
          }
        }

        return { people: [...people.values()], chats: [...chats.values()] };
      }),
    ),
  };
};
