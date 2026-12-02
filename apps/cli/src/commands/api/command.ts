import { CreatedToken, manageTokens, RevokedToken, SavedToken, TokenName } from "@poppet/api";
import type { TokenCommand } from "@poppet/api";
import { Effect, Schema } from "effect";
import { Argument, Command } from "effect/cli";

import type { CLIContext } from "#src/commands/context";
import { jsonFlag } from "#src/commands/flags";
import { printParsed, tableOr, time } from "#src/output";

const printTokenResult = <A>(json: boolean, command: TokenCommand, value: A) => {
  if (command.action === "create") {
    return printParsed(
      json,
      value,
      CreatedToken,
      ({ name, token }) =>
        `Created API token ${name}. Copy it now. Poppet does not show it again.\n${token}`,
    );
  }

  if (command.action === "revoke") {
    return printParsed(json, value, RevokedToken, ({ name }) => `Revoked API token ${name}.`);
  }

  return printParsed(json, value, Schema.Array(SavedToken), (tokens) =>
    tableOr(
      "No API tokens.",
      ["NAME", "CREATED", "LAST USED"],
      tokens.map((token) => [
        token.name,
        time(token.createdAt),
        token.lastUsedAt === null ? "never" : time(token.lastUsedAt),
      ]),
    ),
  );
};

export const apiCommand = (context: CLIContext) => {
  const { runtime, queryWorker } = context;

  const runToken = (command: TokenCommand, json: boolean) =>
    queryWorker(
      { kind: "api-tokens", command },
      manageTokens(command).pipe(Effect.provide(runtime.store)),
    ).pipe(Effect.flatMap((result) => printTokenResult(json, command, result)));

  const nameArgument = Argument.String("name").pipe(Argument.withSchema(TokenName));

  const tokenCommand = Command.make("token", { json: jsonFlag }, ({ json }) =>
    runToken({ action: "list" }, json),
  ).pipe(
    Command.withDescription("Manage tokens for apps and integrations that call the HTTP API"),
    Command.withSubcommands([
      Command.make("create", { name: nameArgument, json: jsonFlag }, ({ name, json }) =>
        runToken({ action: "create", name }, json),
      ).pipe(Command.withDescription("Create a named token and print it once")),
      Command.make("list", { json: jsonFlag }, ({ json }) =>
        runToken({ action: "list" }, json),
      ).pipe(Command.withDescription("List token names and when they were last used")),
      Command.make("revoke", { name: nameArgument, json: jsonFlag }, ({ name, json }) =>
        runToken({ action: "revoke", name }, json),
      ).pipe(Command.withDescription("Revoke a token so its next request is refused")),
    ]),
  );

  return Command.make("api").pipe(
    Command.withDescription("Manage access to the HTTP API"),
    Command.withSubcommands([tokenCommand]),
  );
};
