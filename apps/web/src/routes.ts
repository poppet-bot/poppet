import { Match, Schema } from "effect";
import { Route, Router } from "effect/ui";

export const AppRoute = Router.navigable(
  Route.union({
    Lists: Route.make("/lists"),
    Home: Route.make("/"),
    Chat: Route.make("/chat/:id", { params: { id: Schema.String } }),
    Fallback: Route.make("/*"),
  }),
);

export type AppRoute = typeof AppRoute.Type;

export const sessionIdOf = (route: AppRoute): string | null =>
  Match.value(route).pipe(
    Match.tag("Chat", ({ params }) => params.id),
    Match.orElse(() => null),
  );
