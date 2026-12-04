import { Match, Option, Schema } from "effect";
import type { View } from "effect/ui";
import { Html, Markdown, MarkdownParser } from "effect/ui/html";

const linkProtocols = new Set(["http:", "https:", "mailto:"]);

const isSafeHref = (href: string) => {
  try {
    return linkProtocols.has(new URL(href, "https://relative.invalid/").protocol);
  } catch {
    return false;
  }
};

type InlineTagName = "b" | "i" | "em" | "strong" | "s" | "del" | "sub" | "sup" | "kbd";

// Attribute-free inline tags that models use in replies and tables, rendered as real DOM nodes
// rather than raw HTML strings.
const safeInlinePattern = /<br\s*\/?>|<(b|i|em|strong|s|del|sub|sup|kbd)>([^<]*)<\/\1>/gi;

const renderInlineElement = <Msg>(
  h: Html.H<Msg>,
  tag: InlineTagName,
  body: string,
): View.Content<Msg> =>
  Match.value(tag).pipe(
    Match.when("b", () => h.b(body)),
    Match.when("i", () => h.i(body)),
    Match.when("em", () => h.em(body)),
    Match.when("strong", () => h.strong(body)),
    Match.when("s", () => h.s(body)),
    Match.when("del", () => h.del(body)),
    Match.when("sub", () => h.sub(body)),
    Match.when("sup", () => h.sup(body)),
    Match.when("kbd", () => h.kbd(body)),
    Match.exhaustive,
  );

const isInlineTagName = (tag: string): tag is InlineTagName =>
  tag === "b" ||
  tag === "i" ||
  tag === "em" ||
  tag === "strong" ||
  tag === "s" ||
  tag === "del" ||
  tag === "sub" ||
  tag === "sup" ||
  tag === "kbd";

const renderInlineText = <Msg>(h: Html.H<Msg>, value: string): View.Content<Msg> | string => {
  if (!value.includes("<")) {
    return value;
  }

  const parts: Array<View.Content<Msg> | string> = [];
  let offset = 0;

  for (const match of value.matchAll(safeInlinePattern)) {
    const index = match.index;

    if (index > offset) {
      parts.push(value.slice(offset, index));
    }

    const tag = match[1]?.toLowerCase();

    if (tag === undefined) {
      parts.push(h.br);
    } else if (isInlineTagName(tag)) {
      parts.push(renderInlineElement(h, tag, match[2] ?? ""));
    }

    offset = index + match[0].length;
  }

  if (parts.length === 0) {
    return value;
  }

  if (offset < value.length) {
    parts.push(value.slice(offset));
  }

  return h.span.children(...parts);
};

export const renderMarkdownView = <Msg>(h: Html.H<Msg>, text: string) => {
  const { document } = MarkdownParser.parseMarkdownLenient(text, { islands: {} });

  return Markdown.view(h, document, {
    views: {
      Text: (helper, { value }) => renderInlineText(helper, value),
      Link: (helper, { url, title }, content) =>
        isSafeHref(url)
          ? helper.a
              .attr("href", url)
              .attr("title", Option.getOrUndefined(title))
              .attr("target", "_blank")
              .attr("rel", "noopener noreferrer")
              .children(content)
          : helper.span.children(content),
      Image: (helper, { alt }) => helper.text(alt),
      ListItem: (helper, _item, blocks) => helper.li.children(blocks),
    },
  }).class("markdown");
};

export const MarkdownContent = Html.component({
  name: "MarkdownContent",
  props: Schema.Struct({ text: Schema.String }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => renderMarkdownView(h, h.props.text),
});
