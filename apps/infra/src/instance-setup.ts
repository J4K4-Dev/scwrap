import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Config, Effect, FileSystem, Layer, Option, Redacted } from "effect";
import { Prompt } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import {
  InstanceEnvironmentError,
  cloudflareAccount,
  cloudflareZone,
  deployTokenLink,
  environmentFile,
  environmentFileValues,
  infrastructureTokenLink,
  stageOf,
} from "./instance-environment.ts";

const fail = (message: string) => new InstanceEnvironmentError({ message });

const instanceOrigin = (value: string): Effect.Effect<string, string> => {
  const url = URL.canParse(value) ? new URL(value) : undefined;

  return url?.protocol === "https:" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.username === "" &&
    !url.hostname.endsWith(".workers.dev")
    ? Effect.succeed(url.origin)
    : Effect.fail(
        "An HTTPS origin on a domain in your Cloudflare account, such as https://scwrap.example.com"
      );
};

const secret = (message: string) =>
  Prompt.Password({
    message,
    validate: (input) =>
      input.trim() === ""
        ? Effect.fail("Paste the token")
        : Effect.succeed(input.trim()),
  }).pipe(Prompt.map(Redacted.value));

NodeRuntime.runMain(
  Effect.gen(function* setup() {
    const stage = stageOf(process.argv.slice(2));

    if (Option.isNone(stage)) {
      return yield* fail(
        "Usage: pnpm infra:instance:setup --stage <stage>, a name of lowercase letters, digits and hyphens"
      );
    }

    const fs = yield* FileSystem.FileSystem;
    const file = environmentFile(stage.value);

    const existing: Readonly<Record<string, string>> =
      yield* environmentFileValues(file);

    const interactive = process.stdin.isTTY;
    const added: Record<string, string> = {};

    const configured = Effect.fn("InstanceSetup.configured")(
      function* configured(name: string) {
        return (
          existing[name] ??
          Option.getOrUndefined(
            yield* Config.option(Config.NonEmptyString(name))
          )
        );
      }
    );

    const value = Effect.fn("InstanceSetup.value")(function* value(
      name: string,
      ask: Prompt.Prompt<string>,
      hint: string
    ) {
      const known = yield* configured(name);

      if (known !== undefined) {
        return known;
      }

      if (!interactive) {
        return yield* fail(`Set ${name}. ${hint}`);
      }

      yield* Effect.log(hint);

      const answer = yield* Prompt.run(ask);
      added[name] = answer;

      return answer;
    });

    const url = yield* value(
      "SCWRAP_INSTANCE_URL",
      Prompt.String({
        message: "Instance URL",
        validate: instanceOrigin,
      }),
      "The instance URL is an HTTPS origin on a domain in your Cloudflare account."
    );

    yield* instanceOrigin(url).pipe(
      Effect.mapError((hint) => fail(`SCWRAP_INSTANCE_URL: ${hint}`))
    );

    const token = Redacted.make(
      yield* value(
        "CLOUDFLARE_API_TOKEN",
        secret("Cloudflare infrastructure token"),
        `Create the infrastructure token with this link, keep every permission it selects, and paste it: ${infrastructureTokenLink(stage.value)}`
      )
    );

    const accountId =
      (yield* configured("CLOUDFLARE_ACCOUNT_ID")) ??
      (yield* cloudflareAccount(token));

    const zoneId =
      (yield* configured("SCWRAP_INSTANCE_ZONE_ID")) ??
      (yield* cloudflareZone(token, accountId, url));

    yield* value(
      "SCWRAP_INSTANCE_DEPLOY_TOKEN",
      secret("Cloudflare deployment token"),
      `Create the deployment token, which the instance keeps to install Releases, with this link and paste it: ${deployTokenLink(stage.value)}`
    );

    for (const name of [
      "SCWRAP_INSTANCE_RUN_TOKEN",
      "SCWRAP_INSTANCE_DEPLOYER_TOKEN",
    ]) {
      if ((yield* configured(name)) === undefined) {
        added[name] = Buffer.from(
          crypto.getRandomValues(new Uint8Array(32))
        ).toString("hex");
      }
    }

    if (existing.CLOUDFLARE_ACCOUNT_ID === undefined) {
      added.CLOUDFLARE_ACCOUNT_ID = accountId;
    }

    if (existing.SCWRAP_INSTANCE_ZONE_ID === undefined) {
      added.SCWRAP_INSTANCE_ZONE_ID = zoneId;
    }

    const lines = Object.entries(added).map(
      ([name, content]) => `${name}=${content}\n`
    );

    if (lines.length > 0) {
      yield* fs.writeFileString(
        file,
        `${(yield* fs.exists(file)) ? "" : `# Scwrap instance ${stage.value}. Secret: keep this file out of Git.\n`}${lines.join("")}`,
        { flag: "a", mode: 0o600 }
      );
      yield* fs.chmod(file, 0o600);
    }

    yield* Effect.log(
      `${file} holds stage ${stage.value}: ${Object.keys({
        ...existing,
        ...added,
      })
        .toSorted()
        .join(", ")}. Values in the environment take precedence.`
    );

    return yield* Effect.log(
      `Next: pnpm infra:instance:deploy --stage ${stage.value}`
    );
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))
  )
);
