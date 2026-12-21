import { Schema } from "effect";

import { DeliveryDestination } from "#src/schema";

/** Reads `<gateway>` or `<gateway>:<conversation-id>`, returning null when malformed. */
export const parseDestination = (text: string) => {
  const separator = text.indexOf(":");
  const adapter = separator < 0 ? text : text.slice(0, separator);
  const conversationId = separator < 0 ? null : text.slice(separator + 1);

  if (
    !Schema.is(DeliveryDestination.fields.adapter)(adapter) ||
    (conversationId !== null &&
      (conversationId.length === 0 || conversationId.trim() !== conversationId))
  ) {
    return null;
  }

  return { adapter, conversationId };
};
