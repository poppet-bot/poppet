import { commandReview } from "@poppet/config";
import type { HttpFetch } from "@poppet/provider";
import { geminiReviewer } from "@poppet/reviewer-gemini";
import { jevReviewer } from "@poppet/reviewer-jev";
import { Effect, Layer } from "effect";

export { geminiReviewer, jevReviewer };

export const makeCommandReviewerLive = (options?: { readonly http?: HttpFetch }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* commandReview;

      if (settings.provider === "model") {
        return Layer.empty;
      }

      if (settings.provider === "gemini") {
        return geminiReviewer.layer({
          model: settings.gemini.model,
          http: options?.http,
        });
      }

      return jevReviewer.layer({
        model: settings.jev.model,
        http: options?.http,
      });
    }),
  );

export const CommandReviewerLive = makeCommandReviewerLive();
