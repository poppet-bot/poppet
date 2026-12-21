import { describe, expect, test } from "bun:test";

import { ChatSnapshot } from "@poppet/api/protocol";
import type {
  ChatSession,
  Decision,
  InboxApproval,
  Receipt,
  SessionList,
  Submission,
} from "@poppet/api/protocol";
import { Deferred, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";

import { App, AppCommandsLayer } from "#src/app";
import { ApprovalInbox } from "#src/approvals/approval-inbox";
import { StickyScroll, transcriptView } from "#src/chat/transcript";
import { LazyMarkdown } from "#src/markdown/markdown";
import { renderMarkdownView } from "#src/markdown/render";
import { AppRoute } from "#src/routes";
import { Confirm, PendingStorage, RequestIdGenerator } from "#src/services/browser";
import { ChatApi, SessionEvent, WebApiError } from "#src/services/chat-api";
import type { ChatApiService } from "#src/services/chat-api";

const chatSession = (id: string, title: string | null = id): ChatSession => ({
  id,
  title,
  provider: "test",
  model: "test",
  updatedAt: 0,
});

const emptyList = (
  sessions: ReadonlyArray<ChatSession> = [],
  gateways: ReadonlyArray<string> = [],
): SessionList => ({ sessions, gateways });

const apiError = (status: number | null, message: string, code: string | null = null) =>
  new WebApiError({ status, code, message });

interface TestEnvOptions {
  readonly url?: string;
  readonly api?: Partial<ChatApiService>;
  readonly pending?: Submission | null;
  readonly confirmAnswers?: Array<boolean>;
  readonly ids?: Array<string>;
}

const makeTestLayer = (options: TestEnvOptions = {}) => {
  let savedPending: Submission | null = options.pending ?? null;
  const confirmQueue = [...(options.confirmAnswers ?? [true])];
  const idQueue = [...(options.ids ?? [])];
  let idCounter = 0;

  const history = Router.memoryHistory(options.url ?? "/");

  const apiImpl: ChatApiService = {
    login: () => Effect.void,
    logout: () => Effect.void,
    sessionList: () => Effect.succeed(emptyList()),
    submit: () => Effect.fail(apiError(null, "Unexpected submit")),
    receipt: () => Effect.fail(apiError(404, "Not found")),
    lists: () => Effect.die("Unexpected list request"),
    approvals: () => Effect.succeed([]),
    decide: () => Effect.succeed({}),
    stop: () => Effect.void,
    remove: () => Effect.void,
    events: () => Stream.never,
    ...options.api,
  };

  const services = Layer.mergeAll(
    Layer.succeed(ChatApi, apiImpl),
    Layer.succeed(PendingStorage, {
      load: () => Effect.succeed(Option.fromNullishOr(savedPending)),
      save: (submission) =>
        Effect.sync(() => {
          savedPending = submission;
        }),
      clear: () =>
        Effect.sync(() => {
          savedPending = null;
        }),
    }),
    Layer.succeed(Confirm, {
      ask: () => Effect.sync(() => confirmQueue.shift() ?? false),
    }),
    Layer.succeed(RequestIdGenerator, {
      next: () =>
        Effect.sync(
          () =>
            idQueue.shift() ?? `00000000-0000-4000-8000-${String(++idCounter).padStart(12, "0")}`,
        ),
    }),
  );

  const layer = Layer.mergeAll(
    TestClock.layer(),
    TestHost.layer(),
    Router.make({ routes: AppRoute, history }),
    AppCommandsLayer.pipe(Layer.provide(services)),
    services,
  );

  return {
    layer,
    history,
    getPending: () => savedPending,
  };
};

describe("Markdown", () => {
  test("when Markdown contains links and interactive HTML, renders safe links and inline tags without raw HTML controls", async () => {
    const text = [
      "# Hello",
      "**World**",
      '<script>window.hacked=true</script><img src="https://tracker.test/pixel" onerror="alert(1)"><a href="javascript:alert(1)">raw</a>',
      '<textarea>spoof</textarea><fieldset><label>Choose<select><option>One</option></select></label></fieldset><dialog open>Message</dialog><meter value="1"></meter><progress></progress>',
      '<div style="position:fixed" onclick="alert(1)">block</div>',
      'Line<br>break and <b onclick="alert(1)">bold</b> and <kbd>K</kbd>',
      "[Read more](https://example.com) [mail](mailto:hi@example.com) [here](/chat/abc)",
      "[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c](<java\tscript:alert(1)>) [d](data:text/html,<script>x</script>) [e](vbscript:x) [f](tel:+1234567890)",
      String.raw`<javascript:alert(1)> [g](https://example.com "t\" onmouseover=\"alert(1)")`,
      "![pixel](https://tracker.test/pixel.png)",
      "- [x] done\n- [ ] todo",
      "| a | b |\n|:-|-:|\n| 1 | 2 |",
      '```js\nconst x = "<script>";\n```',
    ].join("\n\n");

    const Host = Html.component({
      name: "MarkdownHost",
      props: Schema.Struct({ text: Schema.String }),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) => renderMarkdownView(h, h.props.text),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Host, { text });
        const markdown = play.root.get(Locator.className("markdown"));

        expect(Locator.textOf(play.root.get(Locator.tag("h1")))).toBe("Hello");
        expect(Locator.textOf(play.root.get(Locator.tag("strong")))).toBe("World");
        expect(play.root.query(Locator.tag("br"))).toBeDefined();
        expect(Locator.textOf(play.root.get(Locator.tag("kbd")))).toBe("K");
        expect(Locator.textOf(play.root.all(Locator.tag("td"))[0]!)).toBe("1");
        expect(Locator.textOf(play.root.get(Locator.tag("code")))).toContain('"<script>"');
        expect(play.root.text()).toContain("<script>window.hacked=true</script>");
        expect(play.root.text()).toContain("pixel");

        const links = play.root.all(Locator.tag("a"));
        expect(links.map((link) => link.attrs?.href)).toEqual([
          "https://example.com",
          "mailto:hi@example.com",
          "/chat/abc",
          "https://example.com",
        ]);

        for (const link of links) {
          expect(link.attrs?.target).toBe("_blank");
          expect(link.attrs?.rel).toBe("noopener noreferrer");
        }

        const allowedTags = new Set(
          "div span h1 p strong em br b kbd a ul li table thead tbody tr th td pre code".split(" "),
        );

        for (const element of Locator.elements(markdown)) {
          if (element.tag !== undefined) {
            expect(allowedTags).toContain(element.tag);
          }

          for (const [attr, value] of Object.entries(element.attrs ?? {})) {
            if (attr === "style") {
              expect(["th", "td"]).toContain(element.tag ?? "");
              expect(value).toMatch(/^text-align:\s*(?:left|center|right);?$/);
            } else {
              expect(["href", "title", "target", "rel", "class"]).toContain(attr);
            }
          }
        }
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
    );
  });

  test("when LazyMarkdown mounts, loads the chunk and renders the markdown container", async () => {
    const Wrapper = Html.component({
      name: "LazyWrapper",
      props: Schema.Struct({ text: Schema.String }),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        LazyMarkdown(h, {
          props: { text: h.props.text },
          fallback: () => h.div.class("whitespace-pre-wrap").children(h.props.text),
        }),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Wrapper, { text: "# Loaded" });
        yield* play.expect(Locator.className("markdown")).toExist();
        yield* play.expect(Locator.tag("h1")).toHaveText("Loaded");
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
    );
  });
});

describe("Transcript", () => {
  test("when a reply streams, updates status and sticky scrolling and settles into one saved answer", async () => {
    const snapshot: ChatSnapshot = {
      session: chatSession("session", "Test"),
      messages: [{ id: 1, runId: "run", role: "user", text: "Hello" }],
      receipts: [],
      active: { id: "run", input: "Hello", text: "" },
    };

    const HarnessMessage = UiSchema.TaggedEnum({
      ChangedAtBottom: { atBottom: Schema.Boolean },
    });

    const Harness = Html.component({
      name: "TranscriptHarness",
      props: Schema.Struct({ snapshot: ChatSnapshot, atBottom: Schema.Boolean }),
      model: Schema.Struct({}),
      message: HarnessMessage,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        transcriptView(h, {
          snapshot: h.props.snapshot,
          sessionId: "session",
          atBottom: h.props.atBottom,
          onAtBottomChange: (atBottom) => HarnessMessage.ChangedAtBottom({ atBottom }),
        }),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Harness, { snapshot, atBottom: false });
        expect(play.root.text()).toContain("Thinking…");
        yield* play.expectMount(
          Locator.className("transcript"),
          StickyScroll({ atBottom: false, revision: "session:1:1:5:run:0:0" }),
        );

        const responding: ChatSnapshot = {
          ...snapshot,
          active: { id: "run", input: "Hello", text: "Hi there" },
        };

        play.root.setProps({ snapshot: responding, atBottom: false });
        yield* TestHost.settle;
        expect(play.root.text()).toContain("Responding…");
        expect(play.root.text()).toContain("Hi there");
        expect(play.root.text()).not.toContain("Thinking…");

        play.root.setProps({ snapshot: responding, atBottom: true });
        yield* TestHost.settle;
        yield* play.expectMount(
          Locator.className("transcript"),
          StickyScroll({ atBottom: true, revision: "session:1:1:5:run:8:0" }),
        );

        const settled: ChatSnapshot = {
          ...responding,
          active: null,
          messages: [
            ...snapshot.messages,
            { id: 2, runId: "run", role: "assistant", text: "Hi there" },
          ],
        };

        play.root.setProps({ snapshot: settled, atBottom: true });
        yield* TestHost.settle;
        expect(
          play.root.all(Locator.and(Locator.className("message"), Locator.className("assistant"))),
        ).toHaveLength(1);
        expect(play.root.text()).not.toContain("Responding…");
        expect(play.root.text()).toContain("Hi there");
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer().layer)),
    );
  });
});

describe("App", () => {
  test("when a list save fails, keeps the draft and shows the error without adding the item", async () => {
    const env = makeTestLayer({
      url: "/lists",
      api: {
        lists: (update) =>
          update
            ? Effect.fail(apiError(409, "Reload lists before saving."))
            : Effect.succeed({
                revision: "initial",
                localDate: "2026-03-01",
                timeZone: "Europe/London",
                lists: [{ id: 1, name: "Inbox", archivedAt: null }],
                items: [],
                reminders: [],
              }),
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        const input = HtmlLocator.label("Add to Inbox");
        yield* play.type(input, "Call Jo");
        yield* play.click(HtmlLocator.role("button", { name: "Add" }));
        yield* play.expect(input).toHaveValue("Call Jo");
        expect(play.root.text()).toContain("Reload lists before saving.");
        expect(play.root.text()).toContain("No items in Inbox.");
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when a submission has an ambiguous outcome, keeps its identifier for recovery without auto-resending", async () => {
    const submissions: Array<Submission> = [];

    const env = makeTestLayer({
      api: {
        submit: (submission) => {
          submissions.push(submission);

          return Effect.fail(apiError(null, "Connection lost"));
        },
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        const composer = HtmlLocator.label("Message Poppet");

        yield* play.type(composer, "Keep this message");
        yield* play.keydown(composer, "Enter", { composing: true });
        yield* play.expectIgnored();
        expect(submissions).toHaveLength(0);

        yield* play.keydown(composer, "Enter");
        expect(submissions).toHaveLength(1);
        expect(env.getPending()).toEqual(submissions[0]!);
        yield* play.expect(composer).toHaveValue("Keep this message");
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );

    const remount = makeTestLayer({
      pending: env.getPending(),
      api: {
        submit: (submission) => {
          submissions.push(submission);

          return Effect.fail(apiError(null, "Connection lost"));
        },
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        expect(submissions).toHaveLength(1);

        yield* play.click(HtmlLocator.role("button", { name: "Recover submission" }));
        expect(submissions).toHaveLength(2);
        expect(submissions[1]).toEqual(submissions[0]);
      }).pipe(Effect.scoped, Effect.provide(remount.layer)),
    );
  });

  test("when switching sidebar filters, keeps the open chat and ignores late results", async () => {
    const finishScheduled = Deferred.makeUnsafe<SessionList, WebApiError>();
    const streams: Array<string> = [];

    const env = makeTestLayer({
      url: "/chat/direct",
      api: {
        sessionList: (source) => {
          if (source === "scheduled") {
            return Deferred.await(finishScheduled);
          }

          if (source === "gateway:slack") {
            return Effect.succeed(
              emptyList([chatSession("slack-thread", "Slack thread")], ["slack"]),
            );
          }

          return Effect.succeed(emptyList([chatSession("direct")], ["slack"]));
        },
        events: (sessionId) => {
          streams.push(sessionId);

          return Stream.never;
        },
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        const select = Locator.tag("select");
        const composer = HtmlLocator.label("Message Poppet");

        yield* play.expect(select).toHaveValue("chat");
        expect(play.root.all(Locator.tag("option")).map((opt) => Locator.textOf(opt))).toEqual([
          "Chats",
          "Scheduled tasks",
          "Slack",
          "All sessions",
        ]);

        yield* play.type(composer, "Draft for direct");
        yield* play.change(select, "scheduled");
        yield* play.change(select, "gateway:slack");

        yield* Deferred.succeed(finishScheduled, emptyList([chatSession("Late task")], ["slack"]));
        yield* TestHost.settle;

        expect(Locator.textOf(play.root.get(Locator.tag("nav")))).toBe("Slack thread");
        expect(env.history.current().url).toBe("/chat/direct");
        yield* play.expect(composer).toHaveValue("Draft for direct");
        expect(streams).toEqual(["direct"]);

        yield* play.click(HtmlLocator.role("button", { name: "+ New conversation" }));
        yield* play.expect(select).toHaveValue("chat");
        expect(env.history.current().url).toBe("/");
        expect(Locator.textOf(play.root.get(Locator.tag("nav")))).toBe("direct");
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when the owner signs out and back in, unmounts in-flight queries and fetches fresh history", async () => {
    const delayedRefresh = Deferred.makeUnsafe<SessionList, WebApiError>();
    let listCalls = 0;

    const env = makeTestLayer({
      api: {
        sessionList: () => {
          listCalls++;

          if (listCalls === 1) {
            return Effect.succeed(emptyList([chatSession("initial", "Initial")]));
          }

          if (listCalls === 2) {
            return Deferred.await(delayedRefresh);
          }

          return Effect.succeed(emptyList([chatSession("fresh", "Fresh")]));
        },
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        expect(Locator.textOf(play.root.get(Locator.tag("nav")))).toBe("Initial");

        yield* TestClock.adjust("5 seconds");
        yield* play.click(HtmlLocator.role("button", { name: "Sign out" }));
        yield* Deferred.succeed(delayedRefresh, emptyList([chatSession("private", "Old history")]));
        yield* TestHost.settle;

        yield* play.expect(Locator.text("Sign in to Poppet")).toExist();

        yield* play.type(HtmlLocator.label("Access key"), "k".repeat(32));
        yield* play.click(HtmlLocator.role("button", { name: "Sign in" }));

        expect(Locator.textOf(play.root.get(Locator.tag("nav")))).toBe("Fresh");

        yield* play.click(HtmlLocator.role("button", { name: "Sign out" }));
        yield* play.expect(Locator.text("Sign in to Poppet")).toExist();
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when a send is pending, throttles duplicates and closes streams on navigation while the run continues", async () => {
    const submitDeferred = Deferred.makeUnsafe<Receipt, WebApiError>();
    const submitRequests: Array<Submission> = [];
    const stopped: Array<string> = [];
    const closedStreams: Array<string> = [];
    const queues = new Map<string, Queue.Queue<SessionEvent>>();

    const env = makeTestLayer({
      api: {
        submit: (submission) => {
          submitRequests.push(submission);

          return Deferred.await(submitDeferred);
        },
        stop: (sessionId) =>
          Effect.sync(() => {
            stopped.push(sessionId);
          }),
        events: (sessionId) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const queue = yield* Queue.unbounded<SessionEvent>();
              queues.set(sessionId, queue);

              return Stream.fromQueue(queue).pipe(
                Stream.ensuring(
                  Effect.sync(() => {
                    closedStreams.push(sessionId);
                  }),
                ),
              );
            }),
          ),
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        const composer = HtmlLocator.label("Message Poppet");

        yield* play.type(composer, "Hello");
        yield* play.keydown(composer, "Enter");
        yield* play.keydown(composer, "Enter");
        expect(submitRequests).toHaveLength(1);

        yield* play.type(composer, "Next message");
        yield* Deferred.succeed(submitDeferred, {
          id: submitRequests[0]!.id,
          sessionId: "first",
          status: "accepted",
          error: null,
        });
        yield* TestHost.settle;

        expect(env.getPending()).toBeNull();
        expect(env.history.current().url).toBe("/chat/first");
        yield* play.expect(Locator.text("Reconnecting…")).toExist();

        const firstQueue = queues.get("first")!;
        Queue.offerUnsafe(
          firstQueue,
          SessionEvent.Snapshot({
            snapshot: {
              session: chatSession("first", "First chat"),
              messages: [],
              receipts: [],
              active: null,
            },
          }),
        );
        yield* TestHost.settle;
        expect(Locator.textOf(play.root.get(Locator.tag("h1")))).toBe("First chat");

        const router = yield* Router.Router;
        yield* router.push(AppRoute.Chat({ params: { id: "second" } }));
        yield* TestHost.settle;
        expect(closedStreams).toContain("first");
        expect(Locator.textOf(play.root.get(Locator.tag("h1")))).toBe("New conversation");

        const secondQueue = queues.get("second")!;
        Queue.offerUnsafe(
          secondQueue,
          SessionEvent.Snapshot({
            snapshot: {
              session: chatSession("second", "Second chat"),
              messages: [],
              receipts: [],
              active: null,
            },
          }),
        );
        yield* TestHost.settle;
        expect(Locator.textOf(play.root.get(Locator.tag("h1")))).toBe("Second chat");
        expect(stopped).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when a submission is rejected or its recovery is forgotten, unlocks the composer", async () => {
    let submitStatus = 403;
    let receiptStatus = 500;

    const env = makeTestLayer({
      api: {
        submit: () => Effect.fail(apiError(submitStatus, "Unavailable")),
        receipt: () => Effect.fail(apiError(receiptStatus, "Unavailable")),
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        const composer = HtmlLocator.label("Message Poppet");

        yield* play.type(composer, "Keep my draft");
        yield* play.keydown(composer, "Enter");
        expect(env.getPending()).toBeNull();
        expect(
          play.root.query(HtmlLocator.role("button", { name: "Recover submission" })),
        ).toBeUndefined();

        submitStatus = 500;
        yield* play.keydown(composer, "Enter");
        expect(env.getPending()?.text).toBe("Keep my draft");
        yield* play.expect(HtmlLocator.role("button", { name: "Recover submission" })).toExist();

        yield* play.click(HtmlLocator.role("button", { name: "Forget recovery" }));
        expect(env.getPending()?.text).toBe("Keep my draft");

        receiptStatus = 404;
        yield* play.click(HtmlLocator.role("button", { name: "Forget recovery" }));
        expect(env.getPending()).toBeNull();
        yield* play.expect(composer).toHaveValue("Keep my draft");
        expect(play.root.text()).toContain("The message may still arrive");
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when signing out during a send, clears the message, unlocks sign-in, and ignores the stale reply", async () => {
    const firstSubmit = Deferred.makeUnsafe<Receipt, WebApiError>();
    const secondSubmit = Deferred.makeUnsafe<Receipt, WebApiError>();
    let calls = 0;

    const env = makeTestLayer({
      api: {
        submit: () => {
          calls++;

          return Deferred.await(calls === 1 ? firstSubmit : secondSubmit);
        },
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        const composer = HtmlLocator.label("Message Poppet");

        yield* play.type(composer, "Private message");
        yield* play.keydown(composer, "Enter");
        yield* play.click(HtmlLocator.role("button", { name: "Sign out" }));

        expect(env.getPending()).toBeNull();
        yield* play.expect(Locator.text("Sign in to Poppet")).toExist();

        yield* play.type(HtmlLocator.label("Access key"), "k".repeat(32));
        yield* play.click(HtmlLocator.role("button", { name: "Sign in" }));

        yield* play.type(composer, "Next message");
        yield* play.keydown(composer, "Enter");

        yield* Deferred.succeed(firstSubmit, {
          id: "first",
          sessionId: "chat",
          status: "accepted",
          error: null,
        });
        yield* TestHost.settle;
        expect(env.getPending()?.text).toBe("Next message");

        yield* Deferred.fail(secondSubmit, apiError(409, "Busy"));
        yield* TestHost.settle;
        expect(env.getPending()).toBeNull();
        expect(play.root.text()).toContain("Busy");
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when polling recovers or sign-out expires, clears the refresh error or local access respectively", async () => {
    let failRefresh = true;

    const env = makeTestLayer({
      api: {
        sessionList: () =>
          failRefresh ? Effect.fail(apiError(502, "Offline")) : Effect.succeed(emptyList()),
        logout: () => Effect.fail(apiError(401, "Sign in")),
        submit: () => Effect.fail(apiError(400, "A submission failed")),
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        expect(play.root.text()).toContain("Offline");

        failRefresh = false;
        yield* play.click(HtmlLocator.role("button", { name: "Try connecting again" }));
        yield* play.expect(HtmlLocator.label("Message Poppet")).toExist();

        const composer = HtmlLocator.label("Message Poppet");
        yield* play.type(composer, "Private draft");
        yield* play.keydown(composer, "Enter");
        expect(play.root.text()).toContain("A submission failed");

        failRefresh = true;
        yield* TestClock.adjust("5 seconds");
        yield* TestHost.settle;
        expect(play.root.text()).toContain("A submission failed");

        failRefresh = false;
        yield* TestClock.adjust("5 seconds");
        yield* TestHost.settle;
        expect(play.root.text()).toContain("A submission failed");

        yield* play.click(HtmlLocator.role("button", { name: "Sign out" }));
        yield* play.expect(Locator.text("Sign in to Poppet")).toExist();
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when deletion is requested, asks for confirmation and leaves the conversation only after success", async () => {
    const session = chatSession("old", "Old plans");
    const deletes: Array<string> = [];
    const closedStreams: Array<string> = [];
    let deleteFails = true;

    const env = makeTestLayer({
      url: "/chat/old",
      confirmAnswers: [false, true, true],
      api: {
        sessionList: () => Effect.succeed(emptyList(deleteFails ? [session] : [])),
        remove: (sessionId) => {
          deletes.push(sessionId);

          return deleteFails
            ? Effect.fail(apiError(409, "Stop the current reply first."))
            : Effect.void;
        },
        events: (sessionId) =>
          Stream.make(
            SessionEvent.Snapshot({
              snapshot: { session, messages: [], receipts: [], active: null },
            }),
          ).pipe(
            Stream.concat(Stream.never),
            Stream.ensuring(
              Effect.sync(() => {
                closedStreams.push(sessionId);
              }),
            ),
          ),
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        const deleteButton = HtmlLocator.role("button", { name: "Delete" });

        yield* play.type(HtmlLocator.label("Message Poppet"), "Unsent");
        yield* play.click(deleteButton);
        expect(deletes).toEqual([]);

        yield* play.click(deleteButton);
        expect(deletes).toEqual(["old"]);
        expect(env.history.current().url).toBe("/chat/old");
        expect(play.root.text()).toContain("Stop the current reply first.");

        deleteFails = false;
        yield* play.click(deleteButton);
        expect(deletes).toEqual(["old", "old"]);
        expect(env.history.current().url).toBe("/");
        expect(Locator.textOf(play.root.get(Locator.tag("nav")))).toBe("");
        expect(closedStreams).toContain("old");
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });

  test("when stopping a reply returns 401, clears authentication", async () => {
    const session = chatSession("same");

    const env = makeTestLayer({
      url: "/chat/same",
      api: {
        stop: () => Effect.fail(apiError(401, "Sign in")),
        events: () =>
          Stream.make(
            SessionEvent.Snapshot({
              snapshot: {
                session,
                messages: [],
                receipts: [],
                active: { id: "run", input: "Hi", text: "Working" },
              },
            }),
          ).pipe(Stream.concat(Stream.never)),
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute));
        yield* play.click(HtmlLocator.role("button", { name: "Stop reply" }));
        yield* play.expect(Locator.text("Sign in to Poppet")).toExist();
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });
});

describe("ApprovalInbox", () => {
  test("when a pending approval is denied, sends the decision and refreshes the inbox", async () => {
    const decisions: Array<{ readonly id: string; readonly decision: Decision["decision"] }> = [];

    const item: InboxApproval = {
      conversation: "discord:thread",
      action: "restart service",
      expiresAt: Date.now() + 60_000,
      card: {
        id: "request",
        title: "Bash approval required",
        summary: "Restart the service",
        codeBlock: {
          label: "Command",
          language: "bash",
          content: "restart service",
          truncated: false,
        },
        fields: [],
        state: "pending",
        actor: null,
      },
    };

    const env = makeTestLayer({
      api: {
        approvals: () => Effect.succeed(decisions.length > 0 ? [] : [item]),
        decide: (id, decision) => {
          decisions.push({ id, decision });

          return Effect.succeed({ state: "denied" });
        },
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(ApprovalInbox, {});

        expect(HtmlLocator.dialogState(play.root.get(Locator.tag("dialog")))).toBe("modal");
        expect(Locator.textOf(play.root.get(Locator.tag("summary")))).toContain("discord:thread");
        expect(Locator.textOf(play.root.get(Locator.tag("code")))).toBe("restart service");

        yield* play.click(HtmlLocator.role("button", { name: "Deny", hidden: true }));

        expect(decisions).toEqual([{ id: "request", decision: "denied" }]);
        expect(play.root.text()).toContain("No pending approvals.");
      }).pipe(Effect.scoped, Effect.provide(env.layer)),
    );
  });
});

describe("ChatApi", () => {
  test("when the browser uses HttpApiClient, decodes session lists, validates access keys and streams snapshots", async () => {
    const snapshot: ChatSnapshot = {
      session: chatSession("s1", "First"),
      messages: [],
      receipts: [],
      active: null,
    };

    const fakeHttpClient = HttpClient.make((request) => {
      const url = new URL(request.url, "http://localhost");

      if (url.pathname === "/api/v1/session-list") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ sessions: [snapshot.session], gateways: ["slack"] }),
          ),
        );
      }

      if (url.pathname === "/api/v1/sessions/s1/events") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(`data: ${JSON.stringify(snapshot)}\n\n`, {
              headers: { "content-type": "text/event-stream" },
            }),
          ),
        );
      }

      if (url.pathname === "/api/v1/sessions/missing/events") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              { code: "not_found", message: "Conversation not found." },
              { status: 404 },
            ),
          ),
        );
      }

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ code: "unauthorized", message: "Sign in to Poppet." }, { status: 401 }),
        ),
      );
    });

    const layer = ChatApi.layerFromHttpClient("http://localhost").pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, fakeHttpClient)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* ChatApi;

        const list = yield* api.sessionList("chat");
        expect(list.sessions.map((session) => session.id)).toEqual(["s1"]);
        expect(list.gateways).toEqual(["slack"]);

        const loginFailure = yield* Effect.flip(api.login("short"));
        expect(loginFailure.status).toBe(400);
        expect(loginFailure.message).toContain("32 to 256");

        const firstEvent = yield* api.events("s1").pipe(Stream.take(1), Stream.runCollect);
        expect(firstEvent).toEqual([SessionEvent.Snapshot({ snapshot })]);

        const missingEvents = yield* api.events("missing").pipe(Stream.take(1), Stream.runCollect);
        expect(missingEvents).toEqual([
          SessionEvent.NotFound({ message: "Conversation not found." }),
        ]);

        const unauthEvents = yield* api.events("unauth").pipe(Stream.take(1), Stream.runCollect);
        expect(unauthEvents).toEqual([SessionEvent.Unauthorized()]);
      }).pipe(Effect.provide(layer)),
    );
  });
});
