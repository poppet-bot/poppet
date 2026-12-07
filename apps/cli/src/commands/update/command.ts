import { dataDirectory as configuredDataDirectory } from "@poppet/config";
import { Effect } from "effect";
import { Command, Flag } from "effect/cli";

import type { CLIContext } from "#src/commands/context";
import { booleanFlag, jsonFlag } from "#src/commands/flags";
import { formatTag } from "#src/commands/update/release";
import {
  checkForUpdate,
  defaultUpdateEnvironment,
  performRollback,
  performUpdate,
} from "#src/commands/update/service";
import type {
  UpdateApplyResult,
  UpdateCheckResult,
  UpdateEnvironment,
  UpdateRollbackResult,
} from "#src/commands/update/service";
import { fields, printResult } from "#src/output";

const renderCheck = (result: UpdateCheckResult) => {
  const status =
    result.latestVersion === null
      ? "No published releases found"
      : result.updateAvailable
        ? `Update available (${formatTag(result.currentVersion)} -> ${formatTag(result.latestVersion)})`
        : `Up to date (${formatTag(result.currentVersion)})`;

  return fields([
    ["Status", status],
    ["Current", formatTag(result.currentVersion)],
    result.latestVersion === null
      ? null
      : ["Latest", `${formatTag(result.latestVersion)}${result.prerelease ? " (prerelease)" : ""}`],
    ["Target", result.target],
    ["Executable", result.executablePath],
    [
      "Rollback",
      result.rollbackAvailable && result.rollbackVersion !== null
        ? `Available (${formatTag(result.rollbackVersion)})`
        : "None",
    ],
  ]);
};

const renderApply = (result: UpdateApplyResult) => {
  if (result.status === "up-to-date") {
    return `Poppet is already up to date (${formatTag(result.version)}).`;
  }

  const lines = [
    `Updated Poppet from ${formatTag(result.previousVersion)} to ${formatTag(result.version)}.`,
  ];

  if (result.workerRestarted) {
    lines.push("Restarted the background worker.");
  }

  lines.push('Run "poppet update rollback" to revert to the previous version.');

  return lines.join("\n");
};

const renderRollback = (result: UpdateRollbackResult) => {
  const lines = [
    `Rolled Poppet back from ${formatTag(result.previousVersion)} to ${formatTag(result.restoredVersion)}.`,
  ];

  if (result.storeRestored) {
    lines.push(
      result.previousStoreCopy !== null
        ? `Restored the pre-update store snapshot (saved previous store to ${result.previousStoreCopy}).`
        : "Restored the pre-update store snapshot.",
    );
  }

  if (result.workerRestarted) {
    lines.push("Restarted the background worker.");
  }

  return lines.join("\n");
};

const targetVersionFlag = Flag.String("version").pipe(
  Flag.withDescription("Install a specific release version (e.g. v0.1.0)"),
  Flag.atMost(1),
  Flag.map(([value]) => value),
);

const preFlag = booleanFlag("pre", "Include prerelease versions");
const checkFlag = booleanFlag("check", "Check for an available update without installing");
const noRestartFlag = booleanFlag("no-restart", "Do not stop or restart the background worker");

const restoreStoreFlag = booleanFlag(
  "restore-store",
  "Restore the pre-update conversation store snapshot",
);

export const updateCommand = (
  context: CLIContext,
  environment: UpdateEnvironment = defaultUpdateEnvironment(context.worker),
) => {
  const rollback = Command.make(
    "rollback",
    {
      restoreStore: restoreStoreFlag,
      noRestart: noRestartFlag,
      json: jsonFlag,
    },
    ({ restoreStore, noRestart, json }) =>
      configuredDataDirectory.pipe(
        Effect.flatMap((directory) =>
          performRollback(directory, { restoreStore, restart: !noRestart }, environment),
        ),
        Effect.flatMap((result) => printResult(json, result, renderRollback)),
      ),
  ).pipe(Command.withDescription("Revert to the previously installed Poppet version"));

  return Command.make(
    "update",
    {
      check: checkFlag,
      pre: preFlag,
      targetVersion: targetVersionFlag,
      noRestart: noRestartFlag,
      json: jsonFlag,
    },
    ({ check, pre, targetVersion, noRestart, json }) =>
      configuredDataDirectory.pipe(
        Effect.flatMap((directory) =>
          check
            ? checkForUpdate(directory, { pre, version: targetVersion }, environment).pipe(
                Effect.flatMap((result) => printResult(json, result, renderCheck)),
              )
            : performUpdate(
                directory,
                { pre, version: targetVersion, restart: !noRestart },
                environment,
              ).pipe(Effect.flatMap((result) => printResult(json, result, renderApply))),
        ),
      ),
  ).pipe(
    Command.withDescription("Update Poppet to a newer release or roll back"),
    Command.withSubcommands([rollback]),
  );
};
