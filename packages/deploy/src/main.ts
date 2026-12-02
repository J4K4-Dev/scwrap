import {
  NodeChildProcessSpawner,
  NodeCrypto,
  NodeFileSystem,
  NodePath,
  NodeRuntime,
  NodeStdio,
  NodeTerminal,
} from "@effect/platform-node-shared";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { command } from "./cli.js";

NodeRuntime.runMain(
  command.pipe(
    Command.run({ version: "0.5.0" }),
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.provideMerge(
          NodeChildProcessSpawner.layer,
          Layer.mergeAll(
            NodeFileSystem.layer,
            NodeCrypto.layer,
            NodePath.layer,
            NodeStdio.layer,
            NodeTerminal.layer
          )
        )
      )
    )
  )
);
