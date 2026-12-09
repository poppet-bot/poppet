import { readProcessText, timeout } from "@poppet/io";
import { Data, Duration, Effect, Redacted, Schema } from "effect";

export class SecretError extends Data.TaggedError("SecretError")<{
  readonly message: string;
}> {}

const outputBytes = 1024 * 1024;

const EnvironmentSecrets = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
);

const tooLarge = () => new Error("op output is too large");

const childEnvironment = (token: string) => ({
  ...Object.fromEntries(
    ["PATH", "HOME"].flatMap((name) =>
      process.env[name] === undefined ? [] : [[name, process.env[name]]],
    ),
  ),
  OP_SERVICE_ACCOUNT_TOKEN: token,
});

const failure = (message: string) => new SecretError({ message });

const firstLine = (text: string, token: string) =>
  (text.split("\n").find((line) => line.trim() !== "") ?? "")
    .replaceAll(token, "[redacted]")
    .trim()
    .slice(0, 300);

/**
 * Reads every secret in a 1Password Environment with `op environment secret list`.
 * The service account token reaches only the `op` child, through its environment.
 */
export const readEnvironment = (options: {
  readonly command: ReadonlyArray<string>;
  readonly environment: string;
  readonly token: Redacted.Redacted<string>;
}) =>
  Effect.gen(function* () {
    const deadline = yield* timeout("secretsReadSeconds");
    const token = Redacted.value(options.token);

    const run = yield* Effect.tryPromise({
      try: async (signal) => {
        const child = Bun.spawn(
          [
            ...options.command,
            "environment",
            "secret",
            "list",
            options.environment,
            "--reveal",
            "--format",
            "json",
          ],
          {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env: childEnvironment(token),
            timeout: Duration.toMillis(deadline),
            killSignal: "SIGKILL",
          },
        );

        const abort = () => child.kill("SIGKILL");
        signal.addEventListener("abort", abort, { once: true });

        try {
          const [stdout, stderr, code] = await Promise.all([
            readProcessText(child, "stdout", outputBytes, tooLarge),
            readProcessText(child, "stderr", outputBytes, tooLarge),
            child.exited,
          ]);

          return { stdout, stderr, code, signalCode: child.signalCode };
        } finally {
          signal.removeEventListener("abort", abort);
          child.kill("SIGKILL");
          await child.exited;
        }
      },
      catch: () =>
        failure(
          "Could not run the 1Password CLI. Install op 2.42 or later, or set secrets.onePassword.executable to its absolute path.",
        ),
    });

    if (run.signalCode !== null) {
      return yield* Effect.fail(
        failure("The 1Password CLI did not finish in time. Check the network and try again."),
      );
    }

    if (run.code !== 0) {
      const detail = firstLine(run.stderr, token);

      return yield* Effect.fail(
        failure(
          `The 1Password CLI could not read the Environment (exit ${run.code})${detail === "" ? "." : `: ${detail}`}`,
        ),
      );
    }

    const secrets = yield* Schema.decodeUnknownEffect(EnvironmentSecrets)(run.stdout).pipe(
      Effect.mapError(() =>
        failure("The 1Password CLI returned output Poppet does not understand. Update op."),
      ),
    );

    return new Map(
      secrets.flatMap(({ name, value }) =>
        value === "" ? [] : [[name, Redacted.make(value)] as const],
      ),
    );
  });
