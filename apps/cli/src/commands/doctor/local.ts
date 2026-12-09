import { lstat } from "node:fs/promises";
import { join } from "node:path";

import type { CommandReviewSettings } from "@poppet/config";
import { isMissingFile } from "@poppet/io";
import { readContextFile } from "@poppet/memory";
import type { ProviderRegistration } from "@poppet/provider";
import { inspectSavedOnePasswordToken, onePasswordTokenEnv } from "@poppet/secrets";
import type { SecretsConfiguration } from "@poppet/secrets/config";
import { Effect } from "effect";

import { geminiReviewer, jevReviewer } from "#src/command-review";
import { finding } from "#src/commands/doctor/report";
import { manageWorker } from "#src/commands/worker/service";

export const fileInfo = (path: string) =>
  lstat(path).catch((cause: unknown) => {
    if (isMissingFile(cause)) {
      return null;
    }

    throw cause;
  });

const fromSecret = (id: string, name: string, subject: string) =>
  finding(
    id,
    "ok",
    "local",
    `${subject} comes from the 1Password secret ${name}. Doctor has not contacted 1Password. An environment key still overrides it.`,
  );

export const inspectAuthentication = (
  directory: string,
  provider: ProviderRegistration,
  secret: string | null = null,
) =>
  Effect.gen(function* () {
    if (secret !== null) {
      return fromSecret("authentication", secret, `The ${provider.name} API key`);
    }

    if (provider.inspectSaved === undefined) {
      return finding(
        "authentication",
        "error",
        "not-checked",
        "Doctor cannot check saved sign-in details for this provider yet.",
        "Run poppet provider status.",
        true,
      );
    }

    const saved = yield* provider.inspectSaved(directory);

    if (!saved.connected) {
      return finding(
        "authentication",
        "warning",
        saved.source,
        "No usable sign-in details were found for this provider.",
        `Run poppet provider login ${provider.id}.`,
      );
    }

    if (saved.expiresAt !== null && saved.expiresAt <= Date.now()) {
      return finding(
        "authentication",
        "warning",
        saved.source,
        "Your saved access token has expired. Poppet may renew it automatically when you next use it.",
        `If your next request fails to sign in, run poppet provider login ${provider.id}.`,
      );
    }

    return finding(
      "authentication",
      "ok",
      saved.source,
      saved.source === "local"
        ? "An API key is set in your environment. Doctor has not tested it."
        : "Sign-in details are saved. Doctor has not contacted the provider to test them.",
    );
  });

export const inspectCommandReview = (
  directory: string,
  settings: CommandReviewSettings,
  secret: string | null = null,
) =>
  Effect.gen(function* () {
    if (settings.provider === "model") {
      return finding(
        "command-review",
        "skipped",
        "local",
        "Bash commands are reviewed by the active chat model.",
      );
    }

    const active =
      settings.provider === "gemini"
        ? {
            label: "Gemini",
            command: "gemini",
            model: settings.gemini.model,
            reviewer: geminiReviewer,
          }
        : {
            label: "Jev",
            command: "jev",
            model: settings.jev.model,
            reviewer: jevReviewer,
          };

    if (secret !== null) {
      return fromSecret(
        "command-review",
        secret,
        `The ${active.label} API key for ${active.model}`,
      );
    }

    const saved = yield* active.reviewer.inspectSaved(directory);

    if (!saved.connected) {
      return finding(
        "command-review",
        "warning",
        saved.source,
        `Bash command review is set to ${active.label} (${active.model}), but no ${active.label} API key was found.`,
        `Run poppet review ${active.command} login or set ${active.reviewer.apiKeyEnv}.`,
      );
    }

    return finding(
      "command-review",
      "ok",
      saved.source,
      saved.source === "local"
        ? `${active.label} (${active.model}) is enabled for Bash command review with an environment API key. Doctor has not tested it.`
        : `${active.label} (${active.model}) is enabled for Bash command review with a saved API key. Doctor has not contacted ${active.label} to test it.`,
    );
  });

export const inspectSecrets = (directory: string, settings: SecretsConfiguration | null) =>
  Effect.gen(function* () {
    if (settings === null) {
      return finding("secrets", "skipped", "local", "No secrets are configured.");
    }

    const executable = settings.onePassword.executable ?? "op";

    if (Bun.which(executable) === null) {
      return finding(
        "secrets",
        "warning",
        "local",
        `Doctor could not find the 1Password CLI (${executable}).`,
        "Install op 2.42 or later, or set secrets.onePassword.executable to its absolute path.",
      );
    }

    const saved = yield* inspectSavedOnePasswordToken(directory);

    if (!saved.connected) {
      return finding(
        "secrets",
        "warning",
        saved.source,
        "Secrets are configured, but no 1Password service account token was found.",
        `Run poppet secrets login or set ${onePasswordTokenEnv}.`,
      );
    }

    return finding(
      "secrets",
      "ok",
      saved.source,
      `${settings.names.length} secret names are allowed from a 1Password Environment. Doctor has not contacted 1Password.`,
    );
  });

export const inspectService = (directory: string) =>
  Effect.gen(function* () {
    const status = yield* manageWorker("status", directory);

    if (status === null) {
      return finding(
        "worker.service",
        "skipped",
        "not-checked",
        "Background service management is unavailable. You can still run Poppet in a terminal.",
      );
    }

    const { installed, active } = status;

    if (!installed) {
      return finding(
        "worker.service",
        "skipped",
        "local",
        active
          ? "The service manager knows about Poppet, but its service file is missing. Check Worker connection to see whether Poppet is responding."
          : "No background service is installed. You can still run Poppet in a terminal.",
      );
    }

    return finding(
      "worker.service",
      active ? "ok" : "warning",
      "local",
      active
        ? "The service manager has Poppet registered. Check Worker connection to see whether it is responding."
        : "The background service is installed but is not active.",
      active ? null : "Run poppet worker start.",
    );
  });

export const inspectContext = (directory: string) =>
  Effect.tryPromise(async () => {
    await Promise.all(
      ["soul.md", "profile.md"].map(async (name) => {
        await readContextFile(join(directory, name), 8192);
      }),
    );

    return finding(
      "context",
      "ok",
      "local",
      "Any existing profile.md and soul.md files are readable and within the 8 KiB limit. Doctor does not check skills.",
    );
  });
