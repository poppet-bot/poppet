import { CommandReviewer, reviewCommand } from "@poppet/agent";
import { commandReview } from "@poppet/config";
import type { HttpFetch } from "@poppet/provider";
import {
  findJevApiKey,
  inspectSavedJevKey,
  jevApiKeyEnv,
  jevCredentialId,
  makeJevCommandReviewerLayer,
  removeJevApiKey,
  saveJevApiKey,
} from "@poppet/reviewer-jev";
import { Effect, Layer } from "effect";

export {
  findJevApiKey,
  inspectSavedJevKey,
  jevApiKeyEnv,
  jevCredentialId,
  removeJevApiKey,
  saveJevApiKey,
};

export const makeCommandReviewerLive = (options?: {
  readonly http?: HttpFetch;
  readonly baseUrl?: string;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* commandReview;

      if (settings.provider === "model") {
        return Layer.succeed(CommandReviewer, {
          review: ({ model, run, ownerRequest, request }) =>
            reviewCommand(model, run, ownerRequest, request),
        });
      }

      return makeJevCommandReviewerLayer({
        model: settings.jev.model,
        http: options?.http,
        baseUrl: options?.baseUrl,
      });
    }),
  );

export const CommandReviewerLive = makeCommandReviewerLive();
