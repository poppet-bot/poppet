import { Effect, Semaphore, Supervisor } from "effect";

// Effect's supervisor reports the semaphore on which each fiber actually suspended.
// @effect-diagnostics experimentalApiUsage:off
export const permitWaiters = (count: number) => {
  const waiting = new Map<number, Semaphore.Semaphore>();
  const ready = Promise.withResolvers<void>();

  const supervisor: Supervisor.Supervisor = {
    onStart: () => {},
    onEnd: () => {},
    onUnblock: (fiber) => {
      waiting.delete(fiber.id);
    },
    onBlock: (fiber, resource) => {
      if (Semaphore.isSemaphore(resource)) {
        waiting.set(fiber.id, resource);

        if ([...waiting.values()].filter((permit) => permit === resource).length === count) {
          ready.resolve();
        }
      }
    },
  };

  return {
    observe: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, Supervisor.Supervisor, supervisor),
    ready: ready.promise,
  };
};

export const forkWaitingForPermit = <A, E, R>(send: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const waiters = permitWaiters(1);

    const fiber = yield* waiters.observe(Effect.forkChild(send));

    yield* Effect.promise(() => waiters.ready);

    return fiber;
  });
