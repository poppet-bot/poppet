import { makeNoulReviewer, NoulAnswer, noulReviewerLayer } from "@poppet/agent";
import type { AgentError } from "@poppet/agent";
import type { HttpFetch } from "@poppet/provider";
import type { Effect, Redacted } from "effect";

import {
  findJevApiKey,
  inspectSavedJevKey,
  jevApiKeyEnv,
  jevCredentialId,
  removeJevApiKey,
  saveJevApiKey,
} from "#src/credentials";

const defaultJevBaseUrl = "https://api.typesafe.ai";

interface JevCommandReviewerOptions {
  readonly key: Effect.Effect<Redacted.Redacted<string>, AgentError>;
  readonly model: string;
  readonly http?: HttpFetch | undefined;
  readonly baseUrl?: string | undefined;
}

export const makeJevCommandReviewer = ({
  baseUrl = defaultJevBaseUrl,
  ...options
}: JevCommandReviewerOptions) =>
  makeNoulReviewer(
    {
      name: "Jev",
      endpoint: `${baseUrl.replace(/\/+$/u, "")}/v1/systemone`,
      answer: NoulAnswer,
      authorize: (key) => ({ Authorization: `Bearer ${key}` }),
      encodeInput: (state) => ({ state }),
    },
    options,
  );

const makeJevCommandReviewerLayer = (options: {
  readonly model: string;
  readonly http?: HttpFetch | undefined;
}) =>
  noulReviewerLayer(
    findJevApiKey,
    `Jev command review is enabled, but no API key is configured. Run poppet review jev login or set ${jevApiKeyEnv}.`,
    (key) => makeJevCommandReviewer({ key, ...options }),
  );

export const jevReviewer = {
  id: jevCredentialId,
  apiKeyEnv: jevApiKeyEnv,
  findKey: findJevApiKey,
  saveKey: saveJevApiKey,
  removeKey: removeJevApiKey,
  inspectSaved: inspectSavedJevKey,
  layer: makeJevCommandReviewerLayer,
} as const;
