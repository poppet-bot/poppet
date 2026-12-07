import { mkdir, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { readProcessText } from "@poppet/io";
import { Effect } from "effect";

import { WorkerError } from "#src/contract";
import type { WorkerAction, WorkerActionResult, WorkerLaunch, WorkerStatus } from "#src/contract";
import { prepareWorkerLog, readWorkerLogs, regularFileInfo } from "#src/logs";
import { createServiceFile } from "#src/service-file";
import { linuxWorkerPaths as workerPaths } from "#src/service-paths";

interface SystemctlRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

type Systemctl = (args: ReadonlyArray<string>, signal?: AbortSignal) => Promise<SystemctlRun>;

export const userConfigHome = (home: string, configured: string | undefined) =>
  configured !== undefined && isAbsolute(configured) ? configured : join(home, ".config");

const plainText = (value: string) => {
  // eslint-disable-next-line no-control-regex -- The check targets control characters.
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new WorkerError({ message: "Worker settings cannot contain control characters." });
  }

  return value;
};

const specifierText = (value: string) => plainText(value).replaceAll("%", "%%");

const quotedText = (value: string) =>
  `"${specifierText(value)
    .replaceAll("\\", String.raw`\\`)
    .replaceAll('"', String.raw`\"`)}"`;

const workerUnit = (launch: WorkerLaunch) => {
  const command = [launch.executable, ...launch.arguments]
    .map((argument) => quotedText(argument).replaceAll("$", () => "$$"))
    .join(" ");

  const environment = Array.from(launch.environment, ([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new WorkerError({ message: `Invalid worker environment name: ${key}.` });
    }

    return `Environment=${quotedText(`${key}=${value}`)}\n`;
  }).join("");

  if (!isAbsolute(launch.workingDirectory) || launch.workingDirectory.endsWith("\\")) {
    throw new WorkerError({
      message: "Worker working directory must be an absolute path without a trailing backslash.",
    });
  }

  return `[Unit]
Description=Poppet worker

[Service]
Type=exec
ExecStart=${command}
WorkingDirectory=${specifierText(launch.workingDirectory)}
${environment}Restart=always
RestartSec=30
TimeoutStopSec=30
KillMode=mixed
UMask=0077

[Install]
WantedBy=default.target
`;
};

const outputTooLarge = () => new WorkerError({ message: "systemctl output exceeded 64 KiB." });

const runSystemctl: Systemctl = async (args, signal) => {
  const executable = Bun.which("systemctl");

  if (executable === null) {
    throw new WorkerError({
      reason: "unavailable",
      message:
        "systemctl is unavailable. Run poppet worker run to start the worker in the foreground.",
    });
  }

  const subprocess = Bun.spawn([executable, "--user", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, LC_ALL: "C" },
    timeout: 35_000,
    killSignal: "SIGKILL",
  });

  const abort = () => subprocess.kill("SIGKILL");
  signal?.addEventListener("abort", abort, { once: true });

  try {
    if (signal?.aborted) {
      abort();
    }

    const [stdout, stderr, code] = await Promise.all([
      readProcessText(subprocess, "stdout", 65_536, outputTooLarge),
      readProcessText(subprocess, "stderr", 65_536, outputTooLarge),
      subprocess.exited,
    ]);

    return { code, stdout, stderr };
  } finally {
    signal?.removeEventListener("abort", abort);
    subprocess.kill("SIGKILL");
    await subprocess.exited;
  }
};

const properties = (stdout: string) =>
  new Map(
    stdout.split("\n").flatMap((line) => {
      const separator = line.indexOf("=");

      return separator === -1 ? [] : [[line.slice(0, separator), line.slice(separator + 1)]];
    }),
  );

const failure = (args: ReadonlyArray<string>, run: SystemctlRun, detail: string) => {
  const bus = /Failed to connect to .*bus/i.test(run.stderr);

  return bus
    ? new WorkerError({
        reason: "unavailable",
        message:
          "systemctl --user could not reach this user's systemd instance. Run it from a login session, or set XDG_RUNTIME_DIR for this user.",
      })
    : new WorkerError({ message: `systemctl ${args[0]} failed (exit ${run.code}). ${detail}` });
};

export function manageWorker<A extends WorkerAction>(
  action: A,
  launch: WorkerLaunch,
  configHome: string,
  systemctl?: Systemctl,
): Effect.Effect<WorkerActionResult<A>, WorkerError>;
export function manageWorker(
  action: WorkerAction,
  launch: WorkerLaunch,
  configHome: string,
  systemctl: Systemctl = runSystemctl,
): Effect.Effect<WorkerStatus | string | null, WorkerError> {
  const operation = Effect.tryPromise({
    try: async (signal) => {
      const paths = workerPaths(launch, configHome);

      if (action === "logs") {
        return await readWorkerLogs(paths.log);
      }

      const installed = (await regularFileInfo(paths.file)) !== null;
      const inspectArgs = ["show", "--property=LoadState,ActiveState", paths.unit];
      const inspection = await systemctl(inspectArgs, signal);

      if (inspection.code !== 0) {
        throw failure(
          inspectArgs,
          inspection,
          "The worker state could not be checked; its registration was retained.",
        );
      }

      const state = properties(inspection.stdout);
      const loaded = state.get("LoadState") === "loaded";
      const activeState = state.get("ActiveState") ?? "inactive";
      const active = activeState !== "inactive" && activeState !== "failed";

      if (action === "status") {
        const status: WorkerStatus = { installed, active, file: paths.file, log: paths.log };

        return status;
      }

      const command = async (args: ReadonlyArray<string>) => {
        const run = await systemctl(args);

        if (run.code !== 0) {
          throw failure(
            args,
            run,
            `Check worker status and worker logs. The service file is ${paths.file}.`,
          );
        }
      };

      if (
        installed &&
        !loaded &&
        (action === "start" || action === "restart" || action === "uninstall")
      ) {
        await command(["daemon-reload"]);
      }

      if (action === "stop" || action === "uninstall") {
        if (action === "uninstall" && installed) {
          await command(["disable", "--now", paths.unit]);
          await unlink(paths.file);
          await command(["daemon-reload"]);
        } else if (active) {
          await command(["stop", paths.unit]);
        }

        return action === "stop"
          ? "Worker stopped. It will start again at login; worker uninstall disables that."
          : "Worker uninstalled. Tasks, results, credentials, and logs were retained.";
      }

      if (action === "install") {
        if (installed) {
          throw new WorkerError({
            message:
              "This worker is already installed. Uninstall it before changing its saved settings.",
          });
        }

        const contents = workerUnit(launch);
        await mkdir(paths.units, { recursive: true });
        await prepareWorkerLog(paths.logs, paths.log);

        await createServiceFile(paths.file, contents);

        await command(["daemon-reload"]);
        await command(["enable", "--now", paths.unit]);
      } else if (!installed) {
        throw new WorkerError({ message: "Install the worker first with worker install." });
      } else {
        await command([action === "restart" ? "restart" : "start", paths.unit]);
      }

      if (action === "restart") {
        return "Worker restarted. Check worker status for readiness.";
      }

      return "Worker started. It will run at login while this user is logged in. Check worker status for readiness.";
    },
    catch: (cause) =>
      cause instanceof WorkerError
        ? cause
        : new WorkerError({
            message:
              "Could not manage the background worker. Check that systemd is available and check its service file and log permissions.",
          }),
  });

  if (action === "status") {
    return operation.pipe(
      Effect.catchIf(
        (error) => error.reason === "unavailable",
        () => Effect.succeed(null),
      ),
    );
  }

  return action === "logs" ? operation : operation.pipe(Effect.uninterruptible);
}
