import { parseEnv } from "node:util";

import { Effect, FileSystem, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

export class InstanceEnvironmentError extends Schema.TaggedError<InstanceEnvironmentError>()(
  "InstanceEnvironmentError",
  { message: Schema.String }
) {}

export const stageOf = (args: readonly string[]) => {
  const index = args.findLastIndex(
    (arg) => arg === "--stage" || arg.startsWith("--stage=")
  );

  const stage =
    args[index]?.startsWith("--stage=") === true
      ? args[index].slice("--stage=".length)
      : args[index + 1];

  return index !== -1 && stage !== undefined && /^[a-z0-9-]+$/u.test(stage)
    ? Option.some(stage)
    : Option.none();
};

export const environmentFile = (stage: string) =>
  new URL(`../../../.env.${stage}`, import.meta.url).pathname;

export const environmentFileValues = Effect.fn(
  "InstanceEnvironment.fileValues"
)(function* fileValues(path: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(path))) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(parseEnv(yield* fs.readFileString(path))).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && entry[1] !== ""
    )
  );
});

const tokenLink = (name: string, permissionGroups: readonly string[]) =>
  `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${encodeURIComponent(
    JSON.stringify(permissionGroups.map((key) => ({ key, type: "edit" })))
  )}&name=${encodeURIComponent(name)}`;

export const infrastructureTokenLink = (stage: string) =>
  tokenLink(`scwrap-instance-${stage}`, [
    "c1fde68c7bcc44588cbb6ddbc16d6480",
    "5e33b7d77788455c9fdf18cbd38ee5a0",
    "adc8fa2bc6124928a8b3314dc63a1235",
    "bdbcd690c763475a985e8641dddc09f7",
    "bf7481a1826f439697cb59a20b22293e",
    "e086da7e2179491d91ee5f35b3ca210a",
    "6c8a3737f07f46369c1ea1f22138daaf",
    "c8fed203ed3043cba015a93ad1616f1f",
  ]);

export const deployTokenLink = (stage: string) =>
  tokenLink(`scwrap-instance-${stage}-deploy`, [
    "e086da7e2179491d91ee5f35b3ca210a",
    "adc8fa2bc6124928a8b3314dc63a1235",
  ]);

const Listing = Schema.Struct({
  result: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const list = Effect.fn("InstanceEnvironment.list")(function* list(
  token: Redacted.Redacted,
  path: string
) {
  return (yield* HttpClient.get(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { authorization: `Bearer ${Redacted.value(token)}` },
  }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Listing)),
    Effect.timeout("30 seconds"),
    Effect.mapError(
      () =>
        new InstanceEnvironmentError({
          message: `Cloudflare refused GET ${path.split("?")[0]} with CLOUDFLARE_API_TOKEN. Check the token and its permissions.`,
        })
    )
  )).result.map(({ id }) => id);
});

export const cloudflareAccount = Effect.fn("InstanceEnvironment.account")(
  function* account(token: Redacted.Redacted) {
    const accounts = yield* list(token, "/accounts?per_page=50");

    if (accounts.length !== 1 || accounts[0] === undefined) {
      return yield* new InstanceEnvironmentError({
        message: `CLOUDFLARE_API_TOKEN reaches ${accounts.length} accounts. Set CLOUDFLARE_ACCOUNT_ID to choose one.`,
      });
    }

    return accounts[0];
  }
);

export const cloudflareZone = Effect.fn("InstanceEnvironment.zone")(
  function* zone(token: Redacted.Redacted, accountId: string, url: string) {
    const labels = URL.canParse(url) ? new URL(url).hostname.split(".") : [];

    for (let start = 0; start < labels.length - 1; start += 1) {
      const name = labels.slice(start).join(".");

      const [found] = yield* list(
        token,
        `/zones?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(accountId)}`
      );

      if (found !== undefined) {
        return found;
      }
    }

    return yield* new InstanceEnvironmentError({
      message: `No zone of account ${accountId} holds the hostname of SCWRAP_INSTANCE_URL. Add the domain to the account, give CLOUDFLARE_API_TOKEN Zone Read, or set SCWRAP_INSTANCE_ZONE_ID.`,
    });
  }
);

export const cloudflareIds = Effect.fn("InstanceEnvironment.ids")(function* ids(
  environment: Readonly<Record<string, string>>
) {
  const token = Redacted.make(environment.CLOUDFLARE_API_TOKEN ?? "");

  const accountId =
    environment.CLOUDFLARE_ACCOUNT_ID ?? (yield* cloudflareAccount(token));

  return {
    CLOUDFLARE_ACCOUNT_ID: accountId,
    SCWRAP_INSTANCE_ZONE_ID:
      environment.SCWRAP_INSTANCE_ZONE_ID ??
      (yield* cloudflareZone(
        token,
        accountId,
        environment.SCWRAP_INSTANCE_URL ?? ""
      )),
  };
});
