import { CredentialInput } from "@poppet/provider";
import {
  findOnePasswordToken,
  onePasswordTokenEnv,
  removeOnePasswordToken,
  saveOnePasswordToken,
  secretsConfiguration,
} from "@poppet/secrets";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { terminalKeyInput } from "#src/api-key-input";
import type { CLIContext } from "#src/commands/context";
import { jsonFlag } from "#src/commands/flags";
import { printResult, tree } from "#src/output";

export const secretsCommand = (context: CLIContext) => {
  const { runtime } = context;

  const status = (json: boolean) =>
    Effect.gen(function* () {
      const settings = yield* secretsConfiguration;
      const { key, source } = yield* findOnePasswordToken;

      yield* printResult(
        json,
        {
          configured: settings !== null,
          environment: settings?.onePassword.environment ?? null,
          executable: settings?.onePassword.executable ?? "op",
          token: { connected: key !== null, source },
          names: settings?.names ?? [],
        },
        tree,
      );
    }).pipe(Effect.provide([runtime.config, runtime.apiKeys]));

  const login = saveOnePasswordToken.pipe(
    Effect.andThen(Console.log("1Password service account token saved.")),
    Effect.provide([runtime.config, runtime.apiKeys]),
    Effect.provideService(CredentialInput, terminalKeyInput),
  );

  const logout = removeOnePasswordToken.pipe(
    Effect.andThen(
      Console.log(
        `Saved 1Password service account token removed. ${onePasswordTokenEnv}, if set, still applies. The token is not revoked.`,
      ),
    ),
    Effect.provide([runtime.config, runtime.apiKeys]),
  );

  return Command.make("secrets").pipe(
    Command.withDescription(
      `Manage secrets read from a 1Password Environment (${onePasswordTokenEnv} overrides the saved token)`,
    ),
    Command.withSubcommands([
      Command.make("status", { json: jsonFlag }, ({ json }) => status(json)).pipe(
        Command.withDescription("Show secrets settings and token status without values"),
      ),
      Command.make("login", {}, () => login).pipe(
        Command.withDescription("Save a 1Password service account token with hidden input"),
      ),
      Command.make("logout", {}, () => logout).pipe(
        Command.withDescription("Remove the saved 1Password service account token"),
      ),
    ]),
  );
};
