import { Clock, Context, Effect, Schedule } from "effect";

const liveClock = Context.get(Context.empty(), Clock.Clock);

export const waitForCondition = <E, R>(name: string, check: Effect.Effect<boolean, E, R>) =>
  Clock.clockWith((fixtureClock) =>
    check.pipe(
      Effect.provideService(Clock.Clock, fixtureClock),
      Effect.repeat({ while: (ready) => !ready, schedule: Schedule.spaced("5 millis") }),
      Effect.asVoid,
      Effect.timeoutOrElse({
        duration: "3 seconds",
        orElse: () => Effect.die(new Error(`Timed out waiting for ${name}`)),
      }),
      Effect.provideService(Clock.Clock, liveClock),
    ),
  );
