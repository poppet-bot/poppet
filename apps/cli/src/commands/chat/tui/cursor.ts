import { OpenTui } from "@effect/ui-opentui";
import type { TextareaRenderable } from "@opentui/core";
import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Component, Mount, Renderer } from "effect/ui";

import { ChatAppMessage } from "#src/commands/chat/tui/state";

export const composerRef = OpenTui.ref("composer", "textarea");

export const observeCursor = Mount.makeStream(
  "chat/ObserveCursor",
  {},
  (node: TextareaRenderable) =>
    Stream.callback<ReturnType<typeof ChatAppMessage.MovedCursor>>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const moved = () =>
            Queue.offerUnsafe(
              queue,
              ChatAppMessage.MovedCursor({
                cursor: node.editBuffer.cellOffsetToStringIndex(node.cursorOffset),
              }),
            );

          node.editBuffer.on("cursor-changed", moved);
          moved();

          return moved;
        }),
        (moved) =>
          Effect.sync(() => {
            node.editBuffer.off("cursor-changed", moved);
          }),
      ),
    ),
);

export const PositionCursor = Command.make(
  "chat/PositionCursor",
  { args: { draft: Schema.String, cursor: Schema.Number } },
  ({ draft, cursor }) =>
    Renderer.Refs.use((refs) =>
      Effect.map(refs.lookup(composerRef), (found) => {
        if (Option.isSome(found) && found.value.plainText === draft) {
          found.value.cursorOffset = found.value.editBuffer.stringIndexToCellOffset(cursor);
        }

        return Component.noop;
      }),
    ),
);
