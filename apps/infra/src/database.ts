import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { AlchemyContextLive } from "alchemy/AlchemyContext";
import { apply } from "alchemy/Apply";
import { provideFreshArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth/AuthProvider";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import { layerNonInteractive } from "alchemy/Interaction";
import * as Plan from "alchemy/Plan";
import { Stage } from "alchemy/Stage";
import { Console, Effect, Layer } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import database from "../alchemy.database.ts";
import { assertSafeDatabasePlan } from "./database-plan.ts";

const flags = {
  noInput: Flag.Boolean("no-input").pipe(Flag.withDefault(false)),
  stage: Flag.String("stage"),
  yes: Flag.Boolean("yes").pipe(Flag.withDefault(false)),
};

const run = Effect.fn("DatabaseStack.run")(function* run(
  operation: "plan" | "deploy",
  stage: string,
  approved: boolean
) {
  const stack = yield* database.pipe(Effect.provideService(Stage, stage));

  return yield* Effect.gen(function* databasePlan() {
    const plan = yield* Plan.make(stack);
    const { resources } = Plan.describePlan(plan);

    yield* Console.log(`${stack.name}/${stack.stage}`);

    for (const resource of resources) {
      yield* Console.log(
        `${resource.action} ${resource.resourceType} ${resource.logicalId}`
      );
    }

    yield* Effect.sync(() => {
      assertSafeDatabasePlan(resources);
    });

    if (operation === "deploy") {
      if (!approved) {
        return yield* Effect.die(
          "Database deploy requires explicit --yes approval."
        );
      }

      return yield* apply(plan).pipe(Effect.asVoid);
    }

    return yield* Effect.void;
  }).pipe(provideFreshArtifactStore, Effect.provide(stack.services));
});

const command = Command.make("database").pipe(
  Command.withSubcommands([
    Command.make("plan", flags, ({ stage, yes }) => run("plan", stage, yes)),
    Command.make("deploy", flags, ({ stage, yes }) =>
      run("deploy", stage, yes)
    ),
  ])
);

NodeRuntime.runMain(
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        AlchemyContextLive,
        CredentialsStoreLive,
        ProfileStoreLive,
        Layer.succeed(AuthProviders, {}),
        layerNonInteractive()
      ).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
        Layer.provideMerge(FetchHttpClient.layer)
      )
    )
  )
);
