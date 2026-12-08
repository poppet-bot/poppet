import { parseArgs } from "node:util";

import { timeoutSeconds } from "@poppet/io";
import { Console, Effect, Result } from "effect";
import { Prompt } from "effect/cli";

import { GatewayError } from "#src/adapter";
import { GatewayEnvironment, GatewayFetch } from "#src/registration";
import type { GatewayPromptSetup } from "#src/registration";

export const parseSetupFlags = (
  args: ReadonlyArray<string>,
  adapter: string,
  help: string,
  names: ReadonlyArray<string>,
  optional: ReadonlyArray<string> = [],
) =>
  Effect.try({
    try: () => {
      if (args[0] !== "setup") {
        throw new Error("Expected setup");
      }

      const allowed = [...names, ...optional];

      const options = Object.fromEntries(
        allowed.map((name) => [name, { type: "string" as const }]),
      );

      const { values, tokens } = parseArgs({
        args: args.slice(1),
        options,
        strict: true,
        allowPositionals: false,
        tokens: true,
      });

      const supplied = tokens.filter((token) => token.kind === "option").map((token) => token.name);
      const unique = new Set(supplied);

      if (unique.size !== supplied.length || names.some((name) => !unique.has(name))) {
        throw new Error("Expected each required setup flag once without duplicates");
      }

      return values;
    },
    catch: () =>
      new GatewayError({ reason: "configuration", message: `Use gateway ${adapter} ${help}.` }),
  });

/**
 * Offers IDs that a live check found, with a way to type one instead. With
 * nothing found, it goes straight to the typed prompt.
 */
export const pickSetupId = <E, R>(
  message: string,
  found: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  saved: string | undefined,
  typed: Effect.Effect<string, E, R>,
) =>
  Effect.gen(function* () {
    if (found.length === 0) {
      return yield* typed;
    }

    const choice = yield* Prompt.Select<string | null>({
      message,
      choices: [
        ...found.map(({ id, name }) => ({
          title: `${name} (${id})`,
          value: id,
          selected: id === saved,
        })),
        { title: "Enter an ID instead", value: null },
      ],
    });

    return choice ?? (yield* typed);
  });

/** Asks what to do after a live setup check fails. */
export const recoverSetupCheck = (name: string) =>
  Prompt.Select({
    message: "What next?",
    choices: [
      { title: "Enter the token again", value: "retry" as const },
      { title: "Continue without checking", value: "continue" as const },
      { title: `Skip ${name} for now`, value: "skip" as const },
    ],
  });

export const promptValidatedId = (
  message: string,
  value: string | undefined,
  valid: (input: string) => boolean,
  hint: string,
) =>
  Prompt.String({
    message,
    default: value ?? "",
    validate: (input) => (valid(input) ? Effect.succeed(input) : Effect.fail(hint)),
  });

export const loadSavedForSetup = <A>(label: string, load: Effect.Effect<A | null, GatewayError>) =>
  load.pipe(
    Effect.catch(() =>
      Console.log(`Setup cannot read the saved ${label} settings and will replace them.`).pipe(
        Effect.as(null),
      ),
    ),
  );

export const promptCheckedSecret = <Secret, Checked, E, R, R2>(options: {
  readonly label: string;
  readonly saved: Secret | null;
  readonly replaceMessage: string;
  readonly uncheckedMessage: string;
  readonly promptSecret: Effect.Effect<Secret, E, R>;
  readonly check: (secret: Secret) => Effect.Effect<Checked, GatewayError, R2>;
}) =>
  Effect.gen(function* () {
    let replaced =
      options.saved === null ||
      (yield* Prompt.Confirm({ message: options.replaceMessage, initial: false }));

    let secret: Secret =
      replaced || options.saved === null ? yield* options.promptSecret : options.saved;

    let checked = yield* options.check(secret).pipe(Effect.result);

    while (Result.isFailure(checked)) {
      yield* Console.log(checked.failure.message);
      const next = yield* recoverSetupCheck(options.label);

      if (next === "skip") {
        return null;
      }

      if (next === "continue") {
        yield* Console.log(options.uncheckedMessage);

        break;
      }

      replaced = true;
      secret = yield* options.promptSecret;
      checked = yield* options.check(secret).pipe(Effect.result);
    }

    return {
      secret,
      replaced,
      checked: Result.isSuccess(checked) ? checked.success : null,
    };
  });

export const makePromptSetup = (options: {
  readonly removedMessage: string;
  readonly firstMessage: string;
  readonly load: (dataDirectory: string) => Effect.Effect<unknown, GatewayError>;
  readonly remove: (dataDirectory: string) => Effect.Effect<void, GatewayError>;
  readonly prompt: GatewayPromptSetup["prompt"];
}): GatewayPromptSetup => ({
  configured: GatewayEnvironment.use(({ dataDirectory }) =>
    options.load(dataDirectory).pipe(Effect.map((saved) => saved !== null)),
  ),
  prompt: options.prompt,
  remove: GatewayEnvironment.use(({ dataDirectory }) =>
    options.remove(dataDirectory).pipe(Effect.as(options.removedMessage)),
  ),
  firstMessage: options.firstMessage,
});

export const probeJson = (options: {
  readonly url: string;
  readonly method?: "GET" | "POST";
  readonly headers: Record<string, string>;
  readonly onNetworkError: () => GatewayError;
  readonly onBadJson: (status: number) => GatewayError;
}) =>
  Effect.gen(function* () {
    const fetch = yield* GatewayFetch;
    const requestSeconds = yield* timeoutSeconds("gatewayRequestSeconds");

    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(options.url, {
          method: options.method ?? "GET",
          redirect: "error",
          headers: options.headers,
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestSeconds * 1000)]),
        }),
      catch: options.onNetworkError,
    });

    return {
      status: response.status,
      ok: response.ok,
      json: Effect.tryPromise({
        try: () => response.json(),
        catch: () => options.onBadJson(response.status),
      }),
    };
  });
