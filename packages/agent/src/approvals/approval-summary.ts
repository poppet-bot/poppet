import type { Approval } from "@poppet/store";
import { Schema } from "effect";

const stringField = (value: Schema.JsonObject, key: string) => {
  const entry = value[key];

  return Schema.is(Schema.String)(entry) && entry.trim().length > 0 ? entry.trim() : null;
};

export const summarizeRequest = (approval: Approval) => {
  if (approval.kind === "bash") {
    const command = stringField(approval.request, "command");

    if (command !== null) {
      return command;
    }
  } else {
    const target = stringField(approval.request, "target");
    const effects = stringField(approval.request, "effects");

    if (target !== null && effects !== null) {
      return `${target}: ${effects}`;
    }

    if (target !== null) {
      return target;
    }
  }

  return stringField(approval.request, "reason") ?? approval.kind;
};

export const formatConversation = (requester: Schema.JsonObject) => {
  const adapter = stringField(requester, "adapter");
  const conversationId = stringField(requester, "conversationId");

  if (adapter !== null && conversationId !== null) {
    return `${adapter}:${conversationId}`;
  }

  return stringField(requester, "surface") ?? "unknown";
};
