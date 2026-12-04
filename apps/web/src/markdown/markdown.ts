import { Component } from "effect/ui";
import type { Html } from "effect/ui/html";

export const LazyMarkdown = Component.lazy("MarkdownContent", () =>
  import("./render").then((module) => module.MarkdownContent),
);

export const markdownView = <Msg>(h: Html.H<Msg>, text: string, key?: string) => {
  const fallback = () => h.div.class("whitespace-pre-wrap").children(text);

  return key === undefined
    ? LazyMarkdown(h, { props: { text }, fallback })
    : LazyMarkdown(h, { key, props: { text }, fallback });
};
