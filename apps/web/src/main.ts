import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";

import { App, AppCommandsLayer } from "#src/app";
import { AppRoute } from "#src/routes";
import { Confirm, PendingStorage, RequestIdGenerator } from "#src/services/browser";
import { ChatApi } from "#src/services/chat-api";

const root = document.getElementById("app");

if (root) {
  const services = Layer.mergeAll(
    ChatApi.layer,
    PendingStorage.layer,
    Confirm.layer,
    RequestIdGenerator.layer,
  );

  const appLayer = BrowserHost.mount(App, Router.props(AppRoute), root).pipe(
    Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
    Layer.provide(AppCommandsLayer),
    Layer.provide(services),
  );

  void Effect.runPromise(Layer.launch(appLayer));
}
