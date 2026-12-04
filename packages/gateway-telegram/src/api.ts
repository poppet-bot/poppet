import { Schema } from "effect";

const User = Schema.Struct({
  id: Schema.Number,
  is_bot: Schema.Boolean,
  username: Schema.optionalKey(Schema.String),
});

const Entity = Schema.Struct({
  type: Schema.String,
  offset: Schema.Number,
  length: Schema.Number,
  user: Schema.optionalKey(User),
});

const messageFields = {
  message_id: Schema.Number,
  message_thread_id: Schema.optionalKey(Schema.Number),
  is_topic_message: Schema.optionalKey(Schema.Boolean),
  chat: Schema.Struct({
    id: Schema.Number,
    type: Schema.String,
    is_forum: Schema.optionalKey(Schema.Boolean),
  }),
  from: Schema.optionalKey(User),
  sender_chat: Schema.optionalKey(Schema.Struct({ id: Schema.Number })),
  via_bot: Schema.optionalKey(User),
  text: Schema.optionalKey(Schema.String),
  entities: Schema.optionalKey(Schema.Array(Entity)),
  forum_topic_created: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
  forum_topic_edited: Schema.optionalKey(
    Schema.Struct({ name: Schema.optionalKey(Schema.String) }),
  ),
};

export const Message = Schema.Struct({
  ...messageFields,
  reply_to_message: Schema.optionalKey(Schema.Struct(messageFields)),
});

export type Message = typeof Message.Type;

export const CallbackQuery = Schema.Struct({
  id: Schema.String,
  from: User,
  message: Schema.optionalKey(Message),
  data: Schema.optionalKey(Schema.String),
});

export type CallbackQuery = typeof CallbackQuery.Type;

/** A forum topic service message, the only kind the normaliser leaves out that the adapter reads. */
export const TopicEvent = Schema.Struct({
  chat: Schema.Struct({ id: Schema.Number }),
  message_thread_id: Schema.Number,
  forum_topic_created: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
  forum_topic_edited: Schema.optionalKey(
    Schema.Struct({ name: Schema.optionalKey(Schema.String) }),
  ),
});

export const Me = Schema.Struct({ id: Schema.Number, username: Schema.String });

// Each update is decoded separately so one unexpected shape cannot stall the offset.
export const Updates = Schema.Array(
  Schema.Struct({
    update_id: Schema.Number,
    message: Schema.optionalKey(Schema.Unknown),
    callback_query: Schema.optionalKey(Schema.Unknown),
  }),
);

export const Chat = Schema.Struct({
  id: Schema.Number,
  type: Schema.String,
  is_forum: Schema.optionalKey(Schema.Boolean),
});

export const ChatMember = Schema.Struct({
  status: Schema.String,
  can_send_messages: Schema.optionalKey(Schema.Boolean),
});

export const ForumTopic = Schema.Struct({ message_thread_id: Schema.Number, name: Schema.String });

export const Sent = Schema.Struct({ message_id: Schema.Number });

export const Done = Schema.Literal(true);

export const Edited = Schema.Union([Sent, Done]);

/** Fields of an inbound message that the normalised event leaves out. */
export const MessageExtras = Schema.Struct({
  via_bot: Schema.optionalKey(Schema.Unknown),
  chat: Schema.Struct({ is_forum: Schema.optionalKey(Schema.Boolean) }),
});

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** Adapts a test-replaceable fetch to the client `FetchHttpClient` calls with a URL string. */
export const fetchFrom = (fetcher: Fetch): typeof globalThis.fetch =>
  Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
      fetcher(String(input), init ?? {}),
    {
      preconnect: globalThis.fetch.preconnect,
    },
  );
