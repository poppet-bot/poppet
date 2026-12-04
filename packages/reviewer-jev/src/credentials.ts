import {
  ApiKey,
  ApiKeyStore,
  environmentApiKey,
  findApiKey,
  readCredentialFile,
  saveApiKey,
} from "@poppet/credentials";
import { ProviderError, ProviderId } from "@poppet/provider";
import { Effect, Option, Schema } from "effect";

export const jevCredentialId = "jev";
export const jevApiKeyEnv = "POPPET_JEV_API_KEY";

const SavedKey = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), provider: ProviderId, key: ApiKey }),
);

export const findJevApiKey = findApiKey(jevCredentialId, jevApiKeyEnv);

export const saveJevApiKey = saveApiKey(jevCredentialId);

export const removeJevApiKey = ApiKeyStore.use((store) => store.remove(jevCredentialId));

export const inspectSavedJevKey = (directory: string) =>
  Effect.gen(function* () {
    const configured = yield* environmentApiKey(jevCredentialId, jevApiKeyEnv);

    if (Option.isSome(configured)) {
      return { connected: true, source: "local" as const };
    }

    const text = yield* Effect.tryPromise(() =>
      readCredentialFile(directory, `${jevCredentialId}.json`),
    );

    if (text === null) {
      return { connected: false, source: "saved" as const };
    }

    const saved = yield* Schema.decodeUnknownEffect(SavedKey, { onExcessProperty: "error" })(text);

    if (saved.provider !== jevCredentialId) {
      return yield* Effect.fail(
        new ProviderError({
          provider: jevCredentialId,
          reason: "authentication",
          message: "Invalid saved Jev API key file.",
        }),
      );
    }

    return { connected: true, source: "saved" as const };
  });
