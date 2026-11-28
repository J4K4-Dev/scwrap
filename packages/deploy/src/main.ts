import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { command } from "./cli.js";

NodeRuntime.runMain(
  command.pipe(
    Command.run({ version: "0.1.0" }),
    Effect.provide(Layer.merge(FetchHttpClient.layer, NodeServices.layer))
  )
);
