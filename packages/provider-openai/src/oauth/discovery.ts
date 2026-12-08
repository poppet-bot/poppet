import { timeoutOrFail } from "@poppet/io";
import type { HttpFetch } from "@poppet/provider";
import { Effect, Schema } from "effect";

import { chatGPTError, requestFailure } from "#src/connection";
import { networkError, readJson, request } from "#src/oauth/http";

export const Discovery = Schema.Struct({
  issuer: Schema.NonEmptyString,
  authorization_endpoint: Schema.NonEmptyString,
  token_endpoint: Schema.NonEmptyString,
  revocation_endpoint: Schema.NonEmptyString,
  jwks_uri: Schema.NonEmptyString,
});

export type Discovery = typeof Discovery.Type;

export const discoverIssuer = (http: HttpFetch, expectedIssuer: string) =>
  Effect.gen(function* () {
    const response = yield* request(http, `${expectedIssuer}/.well-known/openid-configuration`);

    if (!response.ok) {
      return yield* Effect.fail(requestFailure(response.status));
    }

    const metadata = yield* readJson(response, Discovery, () =>
      chatGPTError("authentication", "OpenAI's identity discovery document was invalid."),
    );

    if (
      metadata.issuer !== expectedIssuer ||
      [
        metadata.authorization_endpoint,
        metadata.token_endpoint,
        metadata.revocation_endpoint,
        metadata.jwks_uri,
      ].some((url) => URL.parse(url)?.origin !== expectedIssuer)
    ) {
      return yield* Effect.fail(
        chatGPTError(
          "authentication",
          "OpenAI's identity endpoints did not match the expected issuer.",
        ),
      );
    }

    return metadata;
  }).pipe(Effect.scoped, timeoutOrFail("providerOAuthSeconds", networkError));
