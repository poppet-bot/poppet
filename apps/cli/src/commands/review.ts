import {
  AppConfig,
  CommandReviewProvider,
  commandReview,
  defaultGeminiDecisionModel,
  defaultJevModel,
  updateConfigFile,
} from "@poppet/config";
import { CredentialInput } from "@poppet/provider";
import { Console, Effect, Match, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { terminalKeyInput } from "#src/api-key-input";
import { geminiReviewer, jevReviewer } from "#src/command-review";
import type { CLIContext } from "#src/commands/context";
import { UsageError } from "#src/commands/errors";
import { jsonFlag } from "#src/commands/flags";
import { printResult, tree } from "#src/output";

const ModelName = Schema.NonEmptyString.check(Schema.isTrimmed());

const restartNote = "Restart the worker to use this change.";

export const reviewCommand = (context: CLIContext) => {
  const { runtime } = context;

  const status = (json: boolean) =>
    Effect.gen(function* () {
      const settings = yield* commandReview;
      const jev = yield* jevReviewer.findKey;
      const gemini = yield* geminiReviewer.findKey;

      yield* printResult(
        json,
        {
          provider: settings.provider,
          jev: {
            model: settings.jev.model,
            connected: jev.key !== null,
            source: jev.source,
          },
          gemini: {
            model: settings.gemini.model,
            connected: gemini.key !== null,
            source: gemini.source,
          },
        },
        tree,
      );
    }).pipe(Effect.provide([runtime.config, runtime.apiKeys]));

  const useProvider = (rawProvider: string, model: Option.Option<string>) =>
    Effect.gen(function* () {
      const provider = yield* Schema.decodeUnknownEffect(CommandReviewProvider)(rawProvider).pipe(
        Effect.mapError(
          () =>
            new UsageError({ message: "Choose model, jev, or gemini for Bash command review." }),
        ),
      );

      if (provider === "model" && Option.isSome(model)) {
        return yield* Effect.fail(
          new UsageError({ message: "--model applies only when selecting jev or gemini." }),
        );
      }

      const keyCheck = yield* Match.value(provider).pipe(
        Match.when("jev", () => jevReviewer.findKey),
        Match.when("gemini", () => geminiReviewer.findKey),
        Match.when("model", () => Effect.succeed(null)),
        Match.exhaustive,
      );

      const { dataDirectory } = yield* AppConfig;
      const requestedModel = Option.getOrUndefined(model);

      const saved = yield* updateConfigFile(dataDirectory, (current) => ({
        ...current,
        commandReview:
          requestedModel === undefined
            ? { ...current.commandReview, provider }
            : provider === "jev"
              ? {
                  ...current.commandReview,
                  provider,
                  jev: { ...current.commandReview?.jev, model: requestedModel },
                }
              : {
                  ...current.commandReview,
                  provider,
                  gemini: { ...current.commandReview?.gemini, model: requestedModel },
                },
      }));

      if (provider === "jev") {
        const selectedModel = saved.commandReview?.jev?.model ?? defaultJevModel;

        yield* Console.log(`Bash command review set to jev (${selectedModel}). ${restartNote}`);

        if (keyCheck?.key === null) {
          yield* Console.log(
            `No Jev API key is configured yet. Run poppet review jev login or set ${jevReviewer.apiKeyEnv}.`,
          );
        }

        return;
      }

      if (provider === "gemini") {
        const selectedModel = saved.commandReview?.gemini?.model ?? defaultGeminiDecisionModel;

        yield* Console.log(`Bash command review set to gemini (${selectedModel}). ${restartNote}`);

        if (keyCheck?.key === null) {
          yield* Console.log(
            `No Gemini API key is configured yet. Run poppet review gemini login or set ${geminiReviewer.apiKeyEnv}.`,
          );
        }

        return;
      }

      yield* Console.log(`Bash command review set to model. ${restartNote}`);
    }).pipe(Effect.provide([runtime.config, runtime.apiKeys]));

  const reviewerCredentialCommand = (
    name: "jev" | "gemini",
    label: string,
    reviewer: typeof jevReviewer | typeof geminiReviewer,
  ) => {
    const login = Effect.gen(function* () {
      yield* reviewer.saveKey;
      yield* Console.log(`API key saved for ${reviewer.id}.`);

      const settings = yield* commandReview;

      if (settings.provider !== name) {
        yield* Console.log(
          `Run poppet review use ${name} to enable ${label} for Bash command review.`,
        );
      }
    }).pipe(
      Effect.provide([runtime.config, runtime.apiKeys]),
      Effect.provideService(CredentialInput, terminalKeyInput),
    );

    const keyStatus = (json: boolean) =>
      reviewer.findKey.pipe(
        Effect.flatMap(({ key, source }) =>
          printResult(json, { provider: reviewer.id, connected: key !== null, source }, tree),
        ),
        Effect.provide([runtime.config, runtime.apiKeys]),
      );

    const logout = reviewer.removeKey.pipe(
      Effect.andThen(
        Console.log(
          `Saved ${reviewer.id} API key removed. An environment API key, if set, still overrides local storage. Remote keys are not revoked.`,
        ),
      ),
      Effect.provide([runtime.config, runtime.apiKeys]),
    );

    return Command.make(name).pipe(
      Command.withDescription(
        `Manage ${label} API credentials for Bash command review (${reviewer.apiKeyEnv} overrides saved keys)`,
      ),
      Command.withShortDescription(`Manage ${label} API credentials`),
      Command.withSubcommands([
        Command.make("login", {}, () => login).pipe(
          Command.withDescription(`Save a ${label} API key with hidden input`),
        ),
        Command.make("status", { json: jsonFlag }, ({ json }) => keyStatus(json)).pipe(
          Command.withDescription(`Show ${label} API key status without secrets`),
        ),
        Command.make("logout", {}, () => logout).pipe(
          Command.withDescription(`Remove the saved ${label} API key`),
        ),
      ]),
    );
  };

  const providerArgument = Argument.String("provider").pipe(
    Argument.withDescription("Bash command reviewer: model, jev, or gemini"),
  );

  const modelFlag = Flag.String("model").pipe(
    Flag.withSchema(ModelName),
    Flag.withDescription("Reviewer model name or alias (for jev or gemini)"),
    Flag.atMost(1),
    Flag.map(([value]) => Option.fromUndefinedOr(value)),
  );

  return Command.make("review").pipe(
    Command.withDescription("Configure Bash command review and reviewer credentials"),
    Command.withSubcommands([
      Command.make("status", { json: jsonFlag }, ({ json }) => status(json)).pipe(
        Command.withDescription("Show Bash command review settings and reviewer status"),
      ),
      Command.make("use", { provider: providerArgument, model: modelFlag }, ({ provider, model }) =>
        useProvider(provider, model),
      ).pipe(Command.withDescription("Select model, jev, or gemini for Bash command review")),
      reviewerCredentialCommand("jev", "Jev", jevReviewer),
      reviewerCredentialCommand("gemini", "Gemini", geminiReviewer),
    ]),
  );
};
