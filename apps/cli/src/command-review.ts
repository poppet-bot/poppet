import { commandReview } from "@poppet/config";
import type { HttpFetch } from "@poppet/provider";
import { jevReviewer } from "@poppet/reviewer-jev";
import { Effect, Layer } from "effect";

export { jevReviewer };

export const makeCommandReviewerLive = (options?: { readonly http?: HttpFetch }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* commandReview;

      if (settings.provider === "model") {
        return Layer.empty;
      }

      return jevReviewer.layer({
        model: settings.jev.model,
        http: options?.http,
      });
    }),
  );

export const CommandReviewerLive = makeCommandReviewerLive();
