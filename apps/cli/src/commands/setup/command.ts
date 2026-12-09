import { styleText } from "node:util";

import { AppConfig, readConfigFile, updateConfigFile } from "@poppet/config";
import { GatewayEnvironment } from "@poppet/gateway";
import { CredentialInput } from "@poppet/provider";
import { Console, Effect } from "effect";
import { Command, Prompt } from "effect/cli";

import { terminalKeyInput } from "#src/api-key-input";
import type { CLIContext } from "#src/commands/context";
import { collectDoctor } from "#src/commands/doctor/collect";
import { inspectService } from "#src/commands/doctor/local";
import { checkLabels } from "#src/commands/doctor/report";
import { UsageError } from "#src/commands/errors";
import { describeGateways, gatewayStates, promptGateways } from "#src/commands/setup/gateways";
import { promptModel, promptProvider } from "#src/commands/setup/provider";
import { describeWorker, setupWorker, workerState } from "#src/commands/setup/worker";

const heading = (text: string) => Console.log(`\n${styleText("bold", text)}`);

export type SetupSection = "provider" | "model" | "gateways" | "worker";

const sectionTitles = {
  provider: "Provider and model",
  model: "Model",
  gateways: "Messaging gateways",
  worker: "Background worker",
} satisfies Record<SetupSection, string>;

const subcommandDescriptions = {
  provider: "Set up only the provider and model",
  model: "Choose a model for the configured provider",
  gateways: "Set up only the messaging gateways",
  worker: "Set up only the background worker",
} satisfies Record<SetupSection, string>;

const chooseSections = (
  only: SetupSection | null,
  rerun: boolean,
  hasProvider: boolean,
  hasGateways: boolean,
) =>
  Effect.gen(function* () {
    const everything: ReadonlyArray<SetupSection> = hasGateways
      ? ["provider", "gateways", "worker"]
      : ["provider", "worker"];

    if (only === "model" && !hasProvider) {
      return yield* Effect.fail(
        new UsageError({
          message: "No provider is configured yet. Run poppet setup provider first.",
        }),
      );
    }

    if (only === "gateways" && !hasGateways) {
      return yield* Effect.fail(
        new UsageError({ message: "No installed gateway supports interactive setup." }),
      );
    }

    if (only !== null) {
      return [only];
    }

    if (!rerun) {
      return ["provider"] as const;
    }

    return yield* Prompt.Select<ReadonlyArray<SetupSection>>({
      message: "What do you want to set up?",
      choices: [
        { title: "Provider and model", value: ["provider"] },
        ...(hasProvider ? [{ title: "Model", value: ["model"] as const }] : []),
        ...(hasGateways ? [{ title: "Messaging gateways", value: ["gateways"] as const }] : []),
        { title: "Background worker", value: ["worker"] },
        { title: "Everything", value: everything },
        { title: "Nothing, keep the current setup", value: [] },
      ],
    });
  });

const setupCheck = (context: CLIContext, service: typeof inspectService) =>
  Effect.gen(function* () {
    yield* heading("Setup check");
    const report = yield* collectDoctor(context, service);

    const problems = report.checks.filter(
      (check) => check.incomplete || check.status === "warning" || check.status === "error",
    );

    yield* Console.log(
      problems.length === 0
        ? "Ready. Doctor found no problems."
        : [
            "Needs attention:",
            ...problems.map(
              (check) =>
                `  - ${checkLabels.get(check.id) ?? check.id}: ${check.message}${check.nextStep === null ? "" : ` ${check.nextStep}`}`,
            ),
            "Run poppet doctor for the full report.",
          ].join("\n"),
    );
  });

const finish = (
  context: CLIContext,
  service: typeof inspectService,
  sections: ReadonlyArray<SetupSection>,
  hasGateways: boolean,
) =>
  Effect.gen(function* () {
    const checkedWorker = sections.includes("worker");

    if (checkedWorker || sections.length === 0) {
      yield* setupCheck(context, service);
    }

    const configured = sections.includes("gateways")
      ? (yield* gatewayStates(context).pipe(
          Effect.provideService(GatewayEnvironment, {
            dataDirectory: (yield* AppConfig).dataDirectory,
          }),
        )).filter((gateway) => gateway.configured)
      : [];

    const rows = [
      ["poppet chat", "Chat in the terminal"],
      ...(hasGateways && configured.length === 0
        ? [["poppet setup gateways", "Connect or change messaging gateways"]]
        : []),
      ...(checkedWorker
        ? []
        : [["poppet setup worker", "Set up or restart the background worker"]]),
      ...configured.map(({ name, setup }) => [name, setup.firstMessage]),
      ["poppet doctor", "Check this setup again later"],
    ];

    const width = Math.max(...rows.map(([label = ""]) => label.length));

    yield* heading("Next steps");
    yield* Console.log(
      rows.map(([label = "", text = ""]) => `  ${label.padEnd(width)}  ${text}`).join("\n"),
    );
  });

export const runSetup = (
  context: CLIContext,
  only: SetupSection | null = null,
  service = inspectService,
) =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const { path, file } = yield* readConfigFile(config.dataDirectory);
    const environment = { dataDirectory: config.dataDirectory };

    const hasGateways = context.gateways.some(({ promptSetup }) => promptSetup !== undefined);

    yield* Console.log(
      [
        `Setting up ${path}`,
        `  Provider  ${file.provider === undefined ? "not chosen" : `${file.provider}, model ${file.model ?? "not chosen"}`}`,
        "Sign-ins are saved immediately; other changes are saved after you review them.",
      ].join("\n"),
    );

    const sections = yield* chooseSections(
      only,
      file.model !== undefined,
      file.provider !== undefined,
      hasGateways,
    );

    if (sections.length === 0) {
      yield* Console.log("Setup left everything unchanged.");
      yield* finish(context, service, sections, hasGateways);

      return;
    }

    const step = (section: SetupSection) =>
      heading(
        `Step ${sections.indexOf(section) + 1} of ${sections.length}: ${sectionTitles[section]}`,
      );

    const promptDrafts = Effect.gen(function* () {
      const gateways = yield* gatewayStates(context);
      yield* Console.log(`  Gateways  ${describeGateways(gateways)}`);

      return yield* promptGateways(gateways, file.homeGateway);
    }).pipe(Effect.provideService(GatewayEnvironment, environment));

    const modelOnly = sections.includes("model");

    let chosen = sections.includes("provider")
      ? yield* step("provider").pipe(Effect.andThen(promptProvider(context, config)))
      : modelOnly && file.provider !== undefined
        ? yield* step("model").pipe(
            Effect.andThen(
              promptModel(context, {
                provider: file.provider,
                model: file.model ?? null,
              }),
            ),
          )
        : null;

    let drafts = sections.includes("gateways")
      ? yield* step("gateways").pipe(Effect.andThen(promptDrafts))
      : [];

    while (chosen !== null || drafts.length > 0) {
      const width = Math.max(8, ...drafts.map(({ name }) => name.length));

      const lines: Array<{ readonly label: string; readonly value: string }> = drafts.map(
        ({ name, draft, saved }) => ({
          label: name,
          value: draft?.summary ?? (saved ? "unchanged" : "not set up"),
        }),
      );

      if (chosen !== null) {
        const unchanged = chosen.provider === file.provider && chosen.model === file.model;

        lines.unshift({
          label: "Provider",
          value: `${chosen.provider}, model ${chosen.model}${unchanged ? " (unchanged)" : ""}`,
        });
      }

      yield* heading("Review");
      yield* Console.log(
        lines.map(({ label, value }) => `  ${label.padEnd(width)}  ${value}`).join("\n"),
      );

      const next = yield* Prompt.Select({
        message: "Save these changes?",
        choices: [
          { title: "Save", value: "save" as const },
          ...(chosen === null
            ? []
            : [
                {
                  title: modelOnly ? "Change the model" : "Change the provider and model",
                  value: "provider" as const,
                },
              ]),
          ...(sections.includes("gateways")
            ? [{ title: "Change the gateways", value: "gateways" as const }]
            : []),
          { title: "Cancel without saving", value: "cancel" as const },
        ],
      });

      if (next === "save") {
        break;
      }

      if (next === "cancel") {
        return yield* Effect.fail(
          new UsageError({ message: "Setup cancelled without saving configuration." }),
        );
      }

      if (next === "provider" && chosen !== null) {
        chosen = modelOnly
          ? yield* promptModel(context, chosen)
          : yield* promptProvider(context, chosen);
      } else {
        drafts = yield* promptDrafts;
      }
    }

    if (chosen !== null) {
      const { provider, model } = chosen;
      yield* updateConfigFile(config.dataDirectory, (current) => ({ ...current, provider, model }));
      yield* Console.log(
        modelOnly
          ? `Saved model ${model} for ${provider} to ${path}.`
          : `Saved provider ${provider} and model ${model} to ${path}.`,
      );
    }

    for (const { name, draft, saved } of drafts) {
      yield* Console.log(
        draft !== null
          ? yield* draft.save
          : saved
            ? `${name} configuration left unchanged.`
            : `${name} not set up.`,
      );
    }

    if (sections.includes("worker")) {
      yield* step("worker");
      const worker = yield* workerState(context, config.dataDirectory);
      yield* Console.log(`  Worker    ${describeWorker(worker)}`);
      yield* setupWorker(context, config.dataDirectory, worker);
    }

    yield* finish(context, service, sections, hasGateways);
  }).pipe(
    Effect.catchTag("QuitError", () =>
      Effect.fail(new UsageError({ message: "Setup cancelled." })),
    ),
    Effect.onError(() => Console.error("Setup stopped. Completed steps above remain saved.")),
    Effect.provide([context.runtime.config, context.runtime.secrets]),
  );

const interactive = (context: CLIContext, only: SetupSection | null) =>
  Effect.suspend(() =>
    process.stdin.isTTY && process.stdout.isTTY
      ? runSetup(context, only).pipe(Effect.provideService(CredentialInput, terminalKeyInput))
      : Effect.fail(
          new UsageError({
            message:
              "Setup needs an interactive terminal. Use provider login in a terminal for credentials; use gateway discord setup and config.json for scripted configuration.",
          }),
        ),
  );

export const setupCommand = (context: CLIContext) =>
  Command.make("setup", {}, () => interactive(context, null)).pipe(
    Command.withDescription("Set up Poppet for terminal chat"),
    Command.withSubcommands(
      (["provider", "model", "gateways", "worker"] as const).map((section) =>
        Command.make(section, {}, () => interactive(context, section)).pipe(
          Command.withDescription(subcommandDescriptions[section]),
        ),
      ),
    ),
  );
