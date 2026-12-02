import { writeFile } from "node:fs/promises";

import { OpenApi } from "effect/http-api";

import { Api } from "../src/contract.ts";

await writeFile(
  new URL("../openapi.json", import.meta.url),
  `${JSON.stringify(OpenApi.fromApi(Api), null, 2)}\n`,
);
