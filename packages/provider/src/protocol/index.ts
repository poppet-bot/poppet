export { responsesModel } from "#src/protocol/responses";

export {
  chatCompletionsModel,
  wireToolName,
  wireToolNames,
  type ChatOptions,
} from "#src/protocol/chat-completions";

export { inferenceFailure, remoteFailure, type RemoteReason } from "#src/protocol/errors";

export {
  openAIClient,
  fetchModelCatalog,
  createCatalogCache,
  credentialCacheKey,
  withCatalogTimeout,
} from "#src/protocol/openai-compatible";

export { userParts } from "#src/protocol/attachments";

export { modelStream } from "#src/protocol/scoped-stream";
