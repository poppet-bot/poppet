import type { ChatSession } from "@poppet/api/protocol";
import type { Html } from "effect/ui/html";

import { wordmark } from "#src/auth/wordmark";
import { AppRoute } from "#src/routes";

interface SidebarViewProps<Msg> {
  readonly open: boolean;
  readonly source: string;
  readonly gateways: ReadonlyArray<string>;
  readonly sessions: ReadonlyArray<ChatSession>;
  readonly sessionId: string | null;
  readonly onNewConversation: Msg;
  readonly onOpenInbox: Msg;
  readonly onFilter: (source: string) => Msg;
  readonly onClose: Msg;
  readonly onSignOut: Msg;
}

const conversationLink = <Msg>(h: Html.H<Msg>, session: ChatSession, active: boolean) =>
  h.a
    .key(session.id)
    .class(
      "mb-1 block rounded-md px-[0.6rem] py-2 text-inherit no-underline hover:bg-surface-hover aria-[current=page]:bg-surface-hover mobile:min-h-11",
    )
    .attr("href", AppRoute.Chat.href({ params: { id: session.id } }))
    .attr("aria-current", active ? "page" : undefined)
    .children(
      h.span
        .class("block truncate text-[0.8125rem]")
        .children(session.title ?? "Untitled conversation"),
    );

export const sidebarView = <Msg>(
  h: Html.H<Msg>,
  {
    open,
    source,
    gateways,
    sessions,
    sessionId,
    onNewConversation,
    onOpenInbox,
    onFilter,
    onClose,
    onSignOut,
  }: SidebarViewProps<Msg>,
) => [
  open
    ? h.button
        .attr("type", "button")
        .class("fixed inset-0 z-2 hidden rounded-none border-0 bg-navy/80 mobile:block")
        .attr("aria-label", "Close conversations")
        .on("click", onClose)
    : undefined,
  h.aside
    .class(
      `flex w-[232px] shrink-0 flex-col gap-3 border-r border-line bg-surface-recessed px-3 py-4 mobile:fixed mobile:inset-y-0 mobile:left-0 mobile:z-3 mobile:w-[min(85vw,300px)] ${open ? "mobile:translate-x-0" : "mobile:-translate-x-full"}`,
    )
    .attr("aria-label", "Conversations")
    .children(
      wordmark(h),
      h.a
        .class(
          "rounded-md border border-line px-[0.65rem] py-[0.4rem] text-cream hover:bg-surface-hover mobile:min-h-11",
        )
        .attr("href", "/lists")
        .children("Lists"),
      h.button
        .attr("type", "button")
        .class("bg-transparent text-left hover:bg-surface-hover")
        .on("click", onNewConversation)
        .children("+ New conversation"),
      h.button
        .attr("type", "button")
        .class("bg-transparent text-left hover:bg-surface-hover")
        .on("click", onOpenInbox)
        .children("Needs you"),
      h.label.class("flex items-center gap-2 px-1 text-muted").children(
        "Show",
        h.select
          .class(
            "min-w-0 flex-1 rounded-md border border-line bg-surface-raised px-2 py-1 text-cream mobile:min-h-11",
          )
          .value(source)
          .on("change", ({ value }) => onFilter(value))
          .children(
            h.option.attr("value", "chat").children("Chats"),
            h.option.attr("value", "scheduled").children("Scheduled tasks"),
            gateways.map((gateway) =>
              h.option
                .key(gateway)
                .attr("value", `gateway:${gateway}`)
                .children(`${gateway.charAt(0).toUpperCase()}${gateway.slice(1)}`),
            ),
            h.option.attr("value", "all").children("All sessions"),
          ),
      ),
      h.nav
        .class("min-h-0 flex-1 overflow-y-auto")
        .children(
          sessions.map((session) => conversationLink(h, session, session.id === sessionId)),
        ),
      h.button
        .attr("type", "button")
        .class("border-transparent bg-transparent text-muted hover:bg-surface-hover")
        .on("click", onSignOut)
        .children("Sign out"),
    ),
];
