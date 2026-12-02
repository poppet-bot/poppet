import { describe, expect, test } from "bun:test";

import { OpenApi } from "effect/http-api";

import { Api } from "#src/contract";

describe("Api", () => {
  test("when the OpenAPI document is generated, matches the checked-in copy", async () => {
    // Run `bun run --cwd packages/api openapi` after changing the contract.
    expect(OpenApi.fromApi(Api)).toEqual(
      await Bun.file(new URL("../openapi.json", import.meta.url)).json(),
    );
  });
});
