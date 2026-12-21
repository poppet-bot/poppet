import { makeNoulReviewer, NoulAnswer, noulReviewerLayer } from "@poppet/agent";
import type { AgentError } from "@poppet/agent";
import type { HttpFetch } from "@poppet/provider";
import { Schema } from "effect";
import type { Effect, Redacted } from "effect";

import {
  findGeminiApiKey,
  geminiApiKeyEnv,
  geminiCredentialId,
  inspectSavedGeminiKey,
  removeGeminiApiKey,
  saveGeminiApiKey,
} from "#src/credentials";

const defaultGeminiBaseUrl = "https://generativelanguage.googleapis.com/v1beta";

const GeminiAnswer = Schema.Struct({
  ...NoulAnswer.fields,
  confidence: Schema.optionalKey(NoulAnswer.fields.noul),
});

interface GeminiCommandReviewerOptions {
  readonly key: Effect.Effect<Redacted.Redacted<string>, AgentError>;
  readonly model: string;
  readonly http?: HttpFetch | undefined;
  readonly baseUrl?: string | undefined;
}

export const makeGeminiCommandReviewer = ({
  baseUrl = defaultGeminiBaseUrl,
  ...options
}: GeminiCommandReviewerOptions) =>
  makeNoulReviewer(
    {
      name: "Gemini",
      endpoint: `${baseUrl.replace(/\/+$/u, "")}/decisions`,
      answer: GeminiAnswer,
      authorize: (key) => ({ "x-goog-api-key": key }),
      encodeInput: (input) => ({ input: JSON.stringify(input) }),
    },
    options,
  );

const makeGeminiCommandReviewerLayer = (options: {
  readonly model: string;
  readonly http?: HttpFetch | undefined;
}) =>
  noulReviewerLayer(
    findGeminiApiKey,
    `Gemini command review is enabled, but no API key is configured. Run poppet review gemini login or set ${geminiApiKeyEnv}.`,
    (key) => makeGeminiCommandReviewer({ key, ...options }),
  );

export const geminiReviewer = {
  id: geminiCredentialId,
  apiKeyEnv: geminiApiKeyEnv,
  findKey: findGeminiApiKey,
  saveKey: saveGeminiApiKey,
  removeKey: removeGeminiApiKey,
  inspectSaved: inspectSavedGeminiKey,
  layer: makeGeminiCommandReviewerLayer,
} as const;
