import {
  BoxRenderable,
  CodeRenderable,
  infoStringToFiletype,
  MarkdownRenderable,
  SyntaxStyle,
  TextRenderable,
} from "@opentui/core";
import type { BoxOptions, CodeOptions, MarkdownOptions, RenderContext } from "@opentui/core";

type NativeScene = RenderContext["nativeScene"];

const cachedSyntaxStyles = new WeakMap<NativeScene, SyntaxStyle>();

const markdownSyntaxStyle = (scene: NativeScene, color: boolean): SyntaxStyle => {
  const existing = cachedSyntaxStyles.get(scene);

  if (existing !== undefined) {
    return existing;
  }

  const style = SyntaxStyle.fromStyles(
    color
      ? {
          "markup.heading": { fg: "#56b6c2", bold: true },
          "markup.heading.1": { fg: "#56b6c2", bold: true, underline: true },
          "markup.heading.2": { fg: "#56b6c2", bold: true },
          "markup.heading.3": { fg: "#e5c07b", bold: true },
          "markup.heading.4": { fg: "#e5c07b" },
          "markup.heading.5": { bold: true },
          "markup.heading.6": { dim: true, bold: true },
          "markup.strong": { bold: true },
          "markup.italic": { italic: true },
          "markup.strikethrough": { strikethrough: true },
          "markup.raw": { fg: "#56b6c2" },
          "markup.raw.block": { fg: "#abb2bf" },
          "markup.quote": { dim: true },
          "markup.list": { fg: "#56b6c2" },
          "markup.link": { fg: "#56b6c2" },
          "markup.link.label": { fg: "#56b6c2", underline: true },
          "markup.link.url": { fg: "#56b6c2", underline: true },
          conceal: { dim: true },
          keyword: { fg: "#56b6c2" },
          "keyword.function": { fg: "#56b6c2" },
          "keyword.return": { fg: "#56b6c2" },
          "keyword.import": { fg: "#56b6c2" },
          "keyword.conditional": { fg: "#56b6c2" },
          "keyword.repeat": { fg: "#56b6c2" },
          "keyword.operator": { fg: "#56b6c2" },
          "keyword.type": { fg: "#56b6c2" },
          "keyword.modifier": { fg: "#56b6c2" },
          "keyword.exception": { fg: "#56b6c2" },
          "keyword.coroutine": { fg: "#56b6c2" },
          built_in: { fg: "#56b6c2" },
          type: { fg: "#e5c07b" },
          "type.builtin": { fg: "#e5c07b" },
          constructor: { fg: "#e5c07b" },
          function: { fg: "#61afef" },
          "function.call": { fg: "#61afef" },
          "function.method": { fg: "#61afef" },
          "function.method.call": { fg: "#61afef" },
          "function.builtin": { fg: "#61afef" },
          string: { fg: "#98c379" },
          "string.escape": { fg: "#56b6c2" },
          "string.regexp": { fg: "#98c379" },
          number: { fg: "#c678dd" },
          boolean: { fg: "#c678dd" },
          constant: { fg: "#c678dd" },
          "constant.builtin": { fg: "#c678dd" },
          property: { fg: "#e06c75" },
          "variable.builtin": { fg: "#e06c75" },
          operator: { fg: "#56b6c2" },
          punctuation: { dim: true },
          "punctuation.bracket": { dim: true },
          "punctuation.delimiter": { dim: true },
          comment: { dim: true },
          "comment.documentation": { dim: true },
        }
      : {
          "markup.heading": {},
          "markup.heading.1": {},
          "markup.heading.2": {},
          "markup.heading.3": {},
          "markup.heading.4": {},
          "markup.heading.5": {},
          "markup.heading.6": {},
          "markup.strong": {},
          "markup.italic": {},
          "markup.strikethrough": {},
          "markup.raw": {},
          "markup.raw.block": {},
          "markup.quote": {},
          "markup.list": {},
          "markup.link": {},
          "markup.link.label": {},
          "markup.link.url": {},
          conceal: {},
        },
    scene,
  );

  cachedSyntaxStyles.set(scene, style);

  return style;
};

const codeBlockTitle = (lang: string | undefined) => {
  const trimmed = lang?.trim();

  return trimmed !== undefined && trimmed.length > 0 ? ` ${trimmed} ` : undefined;
};

export const markdownRenderables = (color: boolean) => ({
  markdown: class PoppetMarkdownRenderable extends MarkdownRenderable {
    constructor(
      ctx: RenderContext,
      options: Omit<MarkdownOptions, "syntaxStyle"> & {
        readonly syntaxStyle?: MarkdownOptions["syntaxStyle"] | undefined;
      },
    ) {
      const blocks = new Map<number, { box: BoxRenderable; code: CodeRenderable }>();
      let isStreaming = () => options.streaming ?? false;

      const configured: MarkdownOptions = {
        ...options,
        syntaxStyle: markdownSyntaxStyle(ctx.nativeScene, color),
        renderBlock: (block, context) => {
          if (block.kind !== "code") {
            return undefined;
          }

          const title = codeBlockTitle(block.lang);

          const boxOptions: BoxOptions = {
            border: true,
            borderStyle: "rounded",
            paddingLeft: 1,
            paddingRight: 1,
            width: "100%",
            flexShrink: 0,
            flexDirection: "column",
          };

          if (color) {
            boxOptions.borderColor = "#5c6370";
          }

          if (title !== undefined) {
            boxOptions.title = title;
          }

          if (!color) {
            const box = new BoxRenderable(ctx, boxOptions);

            box.add(
              new TextRenderable(ctx, {
                content: block.text,
                wrapMode: "word",
                flexShrink: 0,
              }),
            );

            return box;
          }

          const filetype = infoStringToFiletype(block.lang ?? "");
          const existing = blocks.get(block.index);

          if (existing !== undefined) {
            if (!existing.box.isDestroyed && !existing.code.isDestroyed) {
              existing.box.title = title;
              existing.code.filetype = filetype;
              existing.code.streaming = isStreaming();
              existing.code.content = block.text;

              return existing.box;
            }

            blocks.delete(block.index);
          }

          const codeOptions: CodeOptions = {
            content: block.text,
            syntaxStyle: context.syntaxStyle,
            conceal: context.concealCode,
            drawUnstyledText: true,
            streaming: isStreaming(),
            width: "100%",
            flexShrink: 0,
          };

          if (filetype !== undefined) {
            codeOptions.filetype = filetype;
          }

          if (context.treeSitterClient !== undefined) {
            codeOptions.treeSitterClient = context.treeSitterClient;
          }

          const code = new CodeRenderable(ctx, codeOptions);
          const box = new BoxRenderable(ctx, boxOptions);
          box.add(code);
          blocks.set(block.index, { box, code });

          return box;
        },
      };

      super(ctx, configured);

      isStreaming = () => this.streaming;
    }
  },
});
