import type { ChatSession, ChatSnapshot } from "@poppet/api/protocol";
import { Effect, Fiber, Queue, Schema, Stream } from "effect";
import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";

import { ApprovalCard } from "#src/approvals/approval-card";
import { markdownView } from "#src/markdown/markdown";

const isNearBottom = (element: HTMLElement) =>
  element.scrollHeight - element.scrollTop - element.clientHeight < 80;

export const StickyScroll = Mount.makeStream(
  "StickyScroll",
  {
    args: {
      atBottom: Schema.Boolean,
      revision: Schema.String,
    },
  },
  (element: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const updates = yield* Queue.unbounded<boolean>();

        const pin = (atBottom: boolean) => {
          if (atBottom) {
            element.scrollTop = element.scrollHeight;
          }
        };

        pin(initial.atBottom);

        const onScroll = () => {
          Queue.offerUnsafe(updates, isNearBottom(element));
        };

        element.addEventListener("scroll", onScroll, { passive: true });

        const pinFiber = yield* Stream.runForEach(changes, ({ atBottom }) =>
          Effect.sync(() => pin(atBottom)),
        ).pipe(Effect.forkDetach);

        return Stream.fromQueue(updates).pipe(
          Stream.ensuring(
            Effect.gen(function* () {
              element.removeEventListener("scroll", onScroll);
              yield* Fiber.interrupt(pinFiber);
            }),
          ),
        );
      }),
    ),
);

export interface ChatHeaderViewProps<Msg> {
  readonly session: ChatSession | null;
  readonly reconnecting: boolean;
  readonly deletable: boolean;
  readonly onOpenSidebar: Msg;
  readonly onDelete: Msg;
}

export const chatHeaderView = <Msg>(
  h: Html.H<Msg>,
  { session, reconnecting, deletable, onOpenSidebar, onDelete }: ChatHeaderViewProps<Msg>,
) =>
  h.header
    .class(
      "flex min-h-[60px] items-center gap-4 border-b border-line px-5 py-[0.65rem] mobile:gap-[0.65rem] mobile:p-[0.8rem]",
    )
    .children(
      h.button
        .attr("type", "button")
        .class("hidden mobile:block")
        .attr("aria-label", "Open conversations")
        .on("click", onOpenSidebar)
        .children("☰"),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.h1
            .class("m-0 truncate text-sm font-semibold")
            .children(session?.title ?? "New conversation"),
          h.p
            .class("mt-[0.15rem] text-xs wrap-anywhere text-muted")
            .children(
              session
                ? `${session.provider} · ${session.model}`
                : "Uses your configured provider and model",
            ),
        ),
      reconnecting
        ? h.span.class("text-xs text-muted").attr("role", "status").children("Reconnecting…")
        : undefined,
      session
        ? h.button
            .attr("type", "button")
            .class("bg-transparent text-muted hover:bg-surface-hover")
            .disabled(!deletable)
            .attr("title", deletable ? undefined : "Stop the current reply first")
            .on("click", onDelete)
            .children("Delete")
        : undefined,
    );

const replyStatus = <Msg>(h: Html.H<Msg>, responding: boolean) =>
  h.span
    .class(`pl-2 font-normal text-muted ${responding ? "" : "motion-safe:animate-thinking"}`)
    .children(responding ? "Responding…" : "Thinking…");

const messageItem = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly key: string;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly streaming?: boolean;
  },
) =>
  h.article
    .key(options.key)
    .class(`message group mb-7 wrap-anywhere ${options.role}`)
    .children(
      h.div
        .class("message-label mb-1.5 text-xs font-medium text-accent group-[.user]:text-cream")
        .children(
          options.role === "user" ? "You" : "Poppet",
          options.streaming ? [" ", replyStatus(h, Boolean(options.text))] : undefined,
        ),
      options.role === "assistant"
        ? markdownView(h, options.text, `${options.key}:md`)
        : h.div.class("whitespace-pre-wrap").children(options.text),
    );

const scrollRevision = (snapshot: ChatSnapshot | null, sessionId: string | null) => {
  const lastMessage = snapshot?.messages.at(-1);

  return [
    sessionId ?? "new",
    snapshot?.messages.length ?? 0,
    lastMessage?.id ?? 0,
    lastMessage?.text.length ?? 0,
    snapshot?.active?.id ?? "",
    snapshot?.active?.text.length ?? 0,
    snapshot?.receipts.length ?? 0,
  ].join(":");
};

export interface TranscriptViewProps<Msg> {
  readonly snapshot: ChatSnapshot | null;
  readonly sessionId: string | null;
  readonly atBottom: boolean;
  readonly onAtBottomChange: (value: boolean) => Msg;
}

export const transcriptView = <Msg>(
  h: Html.H<Msg>,
  { snapshot, sessionId, atBottom, onAtBottomChange }: TranscriptViewProps<Msg>,
) => {
  const active = snapshot?.active ?? null;
  const latest = snapshot?.receipts.at(-1);

  return h.div
    .class("transcript min-h-0 flex-1 overflow-y-auto overscroll-contain")
    .onMount(
      StickyScroll({ atBottom, revision: scrollRevision(snapshot, sessionId) }).pipe(
        Mount.map(onAtBottomChange),
      ),
    )
    .children(
      h.div.class("mx-auto max-w-[800px] px-8 pt-6 pb-3 mobile:px-4 mobile:pb-2").children(
        sessionId
          ? undefined
          : h.div
              .class("pt-[min(10vh,5rem)]")
              .children(
                h.h2
                  .class("my-[0.65rem] text-xl font-medium tracking-[-0.02em]")
                  .children("How can I help?"),
              ),
        snapshot?.messages.flatMap((message) => [
          message.text || !message.approvals?.length
            ? messageItem(h, {
                key: `msg:${message.id}`,
                role: message.role,
                text: message.text,
              })
            : undefined,
          ...(message.approvals?.map((approval) =>
            ApprovalCard(h, {
              key: `approval:${approval.id}`,
              props: { approval },
            }),
          ) ?? []),
        ]),
        active
          ? [
              snapshot?.messages.some(
                (message) => message.runId === active.id && message.role === "user",
              )
                ? undefined
                : messageItem(h, {
                    key: `active-user:${active.id}`,
                    role: "user",
                    text: active.input,
                  }),
              messageItem(h, {
                key: `active-assistant:${active.id}`,
                role: "assistant",
                text: active.text,
                streaming: true,
              }),
            ]
          : undefined,
        !active && latest?.error
          ? h.p.class("text-[0.85rem] text-error").attr("role", "status").children(latest.error)
          : undefined,
      ),
    );
};
