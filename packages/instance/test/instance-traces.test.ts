import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Option, Result } from "effect";

import { instanceTraces } from "../src/instance-traces.js";

const settingsOf = (variables: Readonly<Record<string, string>>) =>
  instanceTraces().pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(variables)
    ),
    Effect.result
  );

const url = "https://otlp.example.com/v1/traces";

describe("instanceTraces", () => {
  it.effect("turns tracing off without a URL, whatever else is set", () =>
    Effect.gen(function* off() {
      expect(
        yield* settingsOf({
          SCWRAP_INSTANCE_TRACES_HEADERS: "not json",
          SCWRAP_INSTANCE_TRACES_URL: " ",
        })
      ).toStrictEqual(Result.succeed(Option.none()));
    })
  );

  it.effect(
    "keeps credential headers such as basic auth or x-honeycomb-team as a secret, and defaults to OTLP JSON",
    () =>
      Effect.gen(function* credentials() {
        expect(
          yield* settingsOf({
            SCWRAP_INSTANCE_TRACES_HEADERS:
              '{"Authorization":"Basic aWQ6dG9rZW4=","x-honeycomb-team":"key"}',
            SCWRAP_INSTANCE_TRACES_URL: url,
          })
        ).toStrictEqual(
          Result.succeed(
            Option.some({
              headers: true,
              link: null,
              protocol: "http/json",
              token: false,
              url,
            })
          )
        );

        expect(
          yield* settingsOf({
            SCWRAP_INSTANCE_TRACES_PROTOCOL: "http/protobuf",
            SCWRAP_INSTANCE_TRACES_TOKEN: "token",
            SCWRAP_INSTANCE_TRACES_URL: url,
          })
        ).toStrictEqual(
          Result.succeed(
            Option.some({
              headers: false,
              link: null,
              protocol: "http/protobuf",
              token: true,
              url,
            })
          )
        );
      })
  );

  it.effect(
    "refuses a second authorization next to the token, bad header names and unknown protocols",
    () =>
      Effect.gen(function* refuses() {
        for (const variables of [
          {
            SCWRAP_INSTANCE_TRACES_HEADERS: '{"AUTHORIZATION":"Basic x"}',
            SCWRAP_INSTANCE_TRACES_TOKEN: "token",
          },
          { SCWRAP_INSTANCE_TRACES_HEADERS: '{"x team":"key"}' },
          { SCWRAP_INSTANCE_TRACES_HEADERS: '{"x-team":1}' },
          { SCWRAP_INSTANCE_TRACES_PROTOCOL: "grpc" },
        ]) {
          expect(
            Result.isFailure(
              yield* settingsOf({
                ...variables,
                SCWRAP_INSTANCE_TRACES_URL: url,
              })
            )
          ).toBe(true);
        }
      })
  );
});
