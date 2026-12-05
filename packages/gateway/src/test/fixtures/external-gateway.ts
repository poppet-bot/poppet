import { loadGatewaySettings, saveGatewaySettings } from "@poppet/gateway";
import { Effect } from "effect";

export const roundTrip = (directory: string, settings: string) =>
  Effect.gen(function* () {
    yield* saveGatewaySettings(directory, "fixture", settings);

    return yield* loadGatewaySettings(directory, "fixture");
  });
