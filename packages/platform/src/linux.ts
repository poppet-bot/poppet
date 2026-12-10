import { unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { childEnvironment, readProcessText } from "@poppet/io";
import type { Effect } from "effect";

import { WorkerError } from "#src/contract";
import type { WorkerAction, WorkerActionResult, WorkerLaunch, WorkerStatus } from "#src/contract";
import { runWorkerManager } from "#src/lifecycle";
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
    env: childEnvironment(
      [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
        "XDG_CONFIG_HOME",
      ],
      { LC_ALL: "C" },
    ),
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
  const paths = workerPaths(launch, configHome);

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

  return runWorkerManager(action, {
    file: paths.file,
    directory: paths.units,
    logs: paths.logs,
    log: paths.log,
    fallbackMessage:
      "Could not manage the background worker. Check that systemd is available and check its service file and log permissions.",
    nullOnUnavailableStatus: true,
    inspect: async (installed, signal) => {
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

      return {
        active: activeState !== "inactive" && activeState !== "failed",
        beforeMutate:
          installed &&
          !loaded &&
          (action === "start" || action === "restart" || action === "uninstall")
            ? () => command(["daemon-reload"])
            : undefined,
      };
    },
    serviceContents: () => workerUnit(launch),
    stop: async (active) => {
      if (active) {
        await command(["stop", paths.unit]);
      }
    },
    uninstall: async (installed, active) => {
      if (installed) {
        await command(["disable", "--now", paths.unit]);
        await unlink(paths.file);
        await command(["daemon-reload"]);
      } else if (active) {
        await command(["stop", paths.unit]);
      }
    },
    activate: async (activateAction) => {
      if (activateAction === "install") {
        await command(["daemon-reload"]);
        await command(["enable", "--now", paths.unit]);
      } else {
        await command([activateAction === "restart" ? "restart" : "start", paths.unit]);
      }
    },
  });
}
