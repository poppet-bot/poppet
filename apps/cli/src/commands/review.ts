import {
  AppConfig,
  CommandReviewProvider,
  commandReview,
  defaultJevModel,
  updateConfigFile,
} from "@poppet/config";
import { ApiKeyStore, findApiKey, saveApiKey } from "@poppet/credentials";
import { CredentialInput } from "@poppet/provider";
import { Console, Effect, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { terminalKeyInput } from "#src/api-key-input";
import { jevApiKeyEnv, jevCredentialId } from "#src/command-review";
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
      const jev = yield* findApiKey(jevCredentialId, jevApiKeyEnv);

      yield* printResult(
        json,
        {
          provider: settings.provider,
          jev: {
            model: settings.jev.model,
            connected: jev.key !== null,
            source: jev.source,
          },
        },
        tree,
      );
    }).pipe(Effect.provide([runtime.config, runtime.apiKeys]));

  const useProvider = (rawProvider: string, model: Option.Option<string>) =>
    Effect.gen(function* () {
      const provider = yield* Schema.decodeUnknownEffect(CommandReviewProvider)(rawProvider).pipe(
        Effect.mapError(
          () => new UsageError({ message: "Choose model or jev for Bash command review." }),
        ),
      );

      if (provider !== "jev" && Option.isSome(model)) {
        return yield* Effect.fail(
          new UsageError({ message: "--model applies only when selecting jev." }),
        );
      }

      const { dataDirectory } = yield* AppConfig;
      const jevModel = Option.getOrUndefined(model);

      const saved = yield* updateConfigFile(dataDirectory, (current) => ({
        ...current,
        commandReview:
          jevModel === undefined
            ? { ...current.commandReview, provider }
            : {
                ...current.commandReview,
                provider,
                jev: { ...current.commandReview?.jev, model: jevModel },
              },
      }));

      if (provider === "jev") {
        const jev = yield* findApiKey(jevCredentialId, jevApiKeyEnv);
        const selectedModel = saved.commandReview?.jev?.model ?? defaultJevModel;

        yield* Console.log(`Bash command review set to jev (${selectedModel}). ${restartNote}`);

        if (jev.key === null) {
          yield* Console.log(
            `No Jev API key is configured yet. Run poppet review jev login or set ${jevApiKeyEnv}.`,
          );
        }

        return;
      }

      yield* Console.log(`Bash command review set to model. ${restartNote}`);
    }).pipe(Effect.provide([runtime.config, runtime.apiKeys]));

  const jevLogin = Effect.gen(function* () {
    yield* saveApiKey(jevCredentialId);
    yield* Console.log(`API key saved for ${jevCredentialId}.`);

    const settings = yield* commandReview;

    if (settings.provider !== "jev") {
      yield* Console.log("Run poppet review use jev to enable Jev for Bash command review.");
    }
  }).pipe(
    Effect.provide([runtime.config, runtime.apiKeys]),
    Effect.provideService(CredentialInput, terminalKeyInput),
  );

  const jevStatus = (json: boolean) =>
    findApiKey(jevCredentialId, jevApiKeyEnv).pipe(
      Effect.flatMap(({ key, source }) =>
        printResult(json, { provider: jevCredentialId, connected: key !== null, source }, tree),
      ),
      Effect.provide([runtime.config, runtime.apiKeys]),
    );

  const jevLogout = ApiKeyStore.use((store) => store.remove(jevCredentialId)).pipe(
    Effect.andThen(
      Console.log(
        `Saved ${jevCredentialId} API key removed. An environment API key, if set, still overrides local storage. Remote keys are not revoked.`,
      ),
    ),
    Effect.provide([runtime.config, runtime.apiKeys]),
  );

  const providerArgument = Argument.String("provider").pipe(
    Argument.withDescription("Bash command reviewer: model or jev"),
  );

  const modelFlag = Flag.String("model").pipe(
    Flag.withSchema(ModelName),
    Flag.withDescription("Jev model name or alias (defaults to jev-latest)"),
    Flag.atMost(1),
    Flag.map(([value]) => Option.fromUndefinedOr(value)),
  );

  const jevCommand = Command.make("jev").pipe(
    Command.withDescription(
      `Manage Jev API credentials for Bash command review (${jevApiKeyEnv} overrides saved keys)`,
    ),
    Command.withShortDescription("Manage Jev API credentials"),
    Command.withSubcommands([
      Command.make("login", {}, () => jevLogin).pipe(
        Command.withDescription("Save a Jev API key with hidden input"),
      ),
      Command.make("status", { json: jsonFlag }, ({ json }) => jevStatus(json)).pipe(
        Command.withDescription("Show Jev API key status without secrets"),
      ),
      Command.make("logout", {}, () => jevLogout).pipe(
        Command.withDescription("Remove the saved Jev API key"),
      ),
    ]),
  );

  return Command.make("review").pipe(
    Command.withDescription("Configure Bash command review and Jev credentials"),
    Command.withSubcommands([
      Command.make("status", { json: jsonFlag }, ({ json }) => status(json)).pipe(
        Command.withDescription("Show Bash command review settings and Jev status"),
      ),
      Command.make("use", { provider: providerArgument, model: modelFlag }, ({ provider, model }) =>
        useProvider(provider, model),
      ).pipe(Command.withDescription("Select model or jev for Bash command review")),
      jevCommand,
    ]),
  );
};
