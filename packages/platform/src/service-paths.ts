import { createHash } from "node:crypto";
import { join } from "node:path";

import type { WorkerLaunch } from "#src/contract";

const workerId = (directory: string) =>
  createHash("sha256").update(directory).digest("hex").slice(0, 12);

export const linuxWorkerPaths = (launch: WorkerLaunch, configHome: string) => {
  const unit = `bot.poppet.worker.${workerId(launch.dataDirectory)}.service`;

  return {
    unit,
    units: join(configHome, "systemd", "user"),
    file: join(configHome, "systemd", "user", unit),
    logs: join(launch.dataDirectory, "logs"),
    log: join(launch.dataDirectory, "logs", "worker.log"),
  };
};

export const macOSWorkerPaths = (launch: WorkerLaunch, home: string) => {
  const label = `bot.poppet.worker.${workerId(launch.dataDirectory)}`;

  return {
    label,
    plist: join(home, "Library", "LaunchAgents", `${label}.plist`),
    logs: join(launch.dataDirectory, "logs"),
    log: join(launch.dataDirectory, "logs", "worker.log"),
  };
};
