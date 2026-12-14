import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { RunsApi } from "@scwrap/client/protocol";
import { ControllerApi, digest } from "@scwrap/deploy/protocol";
import { Scraper } from "@scwrap/domain";
import { Effect, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { serveDeploymentRequest } from "../src/deployment-http.js";
import { serveRuntimeRequest } from "../src/runtime.js";
import type { RuntimeEnvironment } from "../src/runtime.js";
import { artifact, harness } from "./deployment-harness.js";
import { ownersIn, resultsIn } from "./results.js";

class SoldOut extends Schema.TaggedError<SoldOut>()("SoldOut", {}) {}

const baseUrl = "https://instance.example";

const over = (
  bearer: string,
  serve: (request: Request) => Effect.Effect<Response>
) =>
  HttpClient.make((request) =>
    HttpClientRequest.toWeb(
      HttpClientRequest.bearerToken(request, bearer)
    ).pipe(
      Effect.flatMap(serve),
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      Effect.orDie
    )
  );

const admin = Effect.fnUntraced(function* admin() {
  return [
    {
      admin: true,
      name: "jakob/default",
      sha256: yield* digest("admin-secret"),
      user: "jakob",
    },
    {
      admin: false,
      name: "anna/default",
      sha256: yield* digest("anna-secret"),
      user: "anna",
    },
  ];
});

describe("HttpApi definitions against today's handlers", () => {
  it.effect(
    "accepts text/plain account JSON and returns JSON errors for invalid payloads",
    () =>
      Effect.gen(function* accounts() {
        const h = yield* harness();
        const tokens = yield* admin();

        const post = (path: string, body: string) =>
          serveDeploymentRequest(
            h.service,
            new Request(`${baseUrl}/${path}`, {
              body,
              headers: { authorization: "Bearer admin-secret" },
              method: "POST",
            }),
            tokens
          );

        const added = yield* post("users", '{"name":"bob"}');
        expect(added.status).toBe(200);
        const issued = yield* post("tokens", '{"name":"ci","user":"bob"}');
        expect(yield* Effect.promise(issued.json.bind(issued))).toMatchObject({
          token: "bob/ci",
        });

        for (const body of ["{", '{"name":false}']) {
          const rejected = yield* post("users", body);
          expect(rejected.status).toBe(400);
          expect(
            yield* Effect.promise(rejected.json.bind(rejected))
          ).toMatchObject({
            code: "invalid_request",
            error: "Invalid request",
          });
        }

        const consumed = new Request(`${baseUrl}/tokens`, {
          body: "{}",
          headers: { authorization: "Bearer admin-secret" },
          method: "POST",
        });

        yield* Effect.promise(consumed.text.bind(consumed));

        const unreadable = yield* serveDeploymentRequest(
          h.service,
          consumed,
          tokens
        );

        expect(unreadable.status).toBe(400);
        expect(yield* Effect.promise(unreadable.json.bind(unreadable))).toEqual(
          {
            code: "invalid_request",
            error: "Unreadable body",
          }
        );
      })
  );

  it.effect("ControllerApi reads and writes the controller's routes", () =>
    Effect.gen(function* controller() {
      const h = yield* harness();
      const tokens = yield* admin();

      const client = (bearer: string) =>
        HttpApiClient.makeWith(ControllerApi, {
          baseUrl,
          httpClient: over(bearer, (request) =>
            serveDeploymentRequest(h.service, request, tokens)
          ),
        });

      const api = yield* client("admin-secret");
      const state = yield* api.deployments.list({ query: {} });

      const release = yield* artifact("numbers", "v1");

      yield* h.service.deploy(
        JSON.stringify({
          artifact: release,
          deploymentId: "build-numbers-1",
          expectedGeneration: state.generation,
        })
      );
      h.records.set(
        "builds/numbers-1",
        JSON.stringify({ buildId: "numbers-1", status: "passed" })
      );

      const listed = yield* api.deployments.list({
        query: { include: "deployed,isolation,runs" },
      });

      expect(listed.releases).toMatchObject([
        { digest: release.digest, id: "numbers", revision: "v1" },
      ]);

      const removed = yield* api.deployments.deploy({
        payload: {
          deploymentId: "numbers-2",
          expectedGeneration: listed.generation,
          remove: "numbers",
        },
      });

      expect(removed).toMatchObject({
        deploymentId: "numbers-2",
        status: "active",
      });
      expect(
        yield* api.deployments.get({ params: { deploymentId: "numbers-2" } })
      ).toStrictEqual(removed);
      expect((yield* api.deployments.history()).releases.numbers).toMatchObject(
        [{ deploymentId: "build-numbers-1", revision: "v1" }]
      );
      yield* api.deployments.deploy({
        payload: {
          deploymentId: "restore",
          expectedGeneration: removed.generation,
          rollback: "numbers",
        },
      });
      expect(
        (yield* api.deployments.list({ query: {} })).releases
      ).toMatchObject([
        { digest: release.digest, id: "numbers", revision: "v1" },
      ]);

      expect(
        yield* api.deployments.checkPlatform({
          payload: "export const sdk=1",
        })
      ).toStrictEqual({ incompatible: [] });

      const added = yield* api.accounts.addUser({
        payload: { name: "bob" },
      });

      expect(added.token).toBe("bob/default");
      expect(added.url).toMatch(/^https:\/\/instance\.example\/t\/[\w-]{43}$/u);
      expect(
        (yield* api.accounts.createToken({
          payload: { name: "ci", user: "bob" },
        })).token
      ).toBe("bob/ci");
      expect(Object.keys(yield* api.deployments.access())).toContain("bob");
      expect(
        (yield* api.accounts.listUsers()).users.map(({ name }) => name)
      ).toContain("bob");
      expect(
        yield* api.accounts.revokeToken({
          params: { name: "ci", user: "bob" },
        })
      ).toStrictEqual({ revoked: "bob/ci" });
      expect(
        (yield* api.accounts.rotateSecret({
          params: { name: "SCRAPER_SETTINGS" },
          payload: "{}",
        })).name
      ).toBe("SCRAPER_SETTINGS");
      expect(
        (yield* api.accounts.deleteSecret({
          params: { name: "RUNNER_TOKEN" },
        })).name
      ).toBe("RUNNER_TOKEN");

      const connected = yield* api.connections.connect({
        payload: { provider: "browser-run", secret: {} },
      });

      expect(connected).toMatchObject({
        name: "default",
        provider: "browser-run",
      });
      expect(
        (yield* api.connections.list()).connections.map(({ name }) => name)
      ).toStrictEqual(["default"]);

      const requested = yield* api.connections.request({
        payload: { name: "scraping", provider: "browser-use" },
      });

      expect(requested).toMatchObject({
        status: "pending",
        url: `${baseUrl}/connect/${requested.requestId}`,
      });
      expect(
        yield* api.connections.getRequest({
          params: { requestId: requested.requestId },
        })
      ).toStrictEqual(requested);
      expect(
        yield* api.connections.disconnect({
          params: { name: "default", provider: "browser-run" },
        })
      ).toMatchObject({ name: "default", provider: "browser-run" });

      expect(
        yield* Effect.flip(
          api.deployments.get({ params: { deploymentId: "missing" } })
        )
      ).toStrictEqual({ code: "not_found", error: "Not found", status: 404 });
      expect(
        yield* Effect.flip(
          api.connections.disconnect({
            params: { name: "gone", provider: "firecrawl" },
          })
        )
      ).toStrictEqual({
        code: "not_found",
        error: "The instance has no firecrawl connection named gone",
        status: 404,
      });
      expect(
        yield* Effect.flip(
          api.accounts.rotateSecret({
            params: { name: "SCRAPER_SETTINGS" },
            payload: "x".repeat(64 * 1024 + 1),
          })
        )
      ).toStrictEqual({
        code: "too_large",
        error: "Request body too large",
        status: 413,
      });
      expect(
        yield* Effect.flip((yield* client("anna-secret")).deployments.access())
      ).toStrictEqual({
        code: "out_of_scope",
        error: "This token may not change this",
        status: 403,
      });
      expect(
        yield* Effect.flip(
          (yield* client("wrong")).deployments.list({ query: {} })
        )
      ).toStrictEqual({
        code: "unauthorized",
        error: "Unauthorized",
        status: 401,
      });
    })
  );

  it.effect("RunsApi lists, describes, runs and reads Scrapers", () =>
    Effect.gen(function* runs() {
      const definition = Scraper.make("numbers", {
        error: SoldOut,
        input: Schema.Struct({ limit: Schema.Finite }),
        output: Schema.Struct({ price: Schema.Finite }),
      });

      const installed = {
        numbers: {
          identity: {
            digest: "worker-v1",
            id: "numbers",
            revision: "v1",
          },
          release: {
            definition,
            stream: () => Stream.make({ price: 1 }, { price: 2 }),
          },
        },
      };

      const results = resultsIn(yield* Ref.make(new Map<string, string>()));
      const owned = yield* ownersIn(results, installed, { immediate: true });

      const env: RuntimeEnvironment = {
        RESULTS: results,
        owners: owned.owners,
        runTokens: yield* admin(),
        sandbox: owned.sandbox,
      };

      const client = (bearer: string) =>
        HttpApiClient.makeWith(RunsApi, {
          baseUrl,
          httpClient: over(bearer, (request) =>
            serveRuntimeRequest(installed, "generation-v1", request, env).pipe(
              Effect.provide(NodeCrypto.layer)
            )
          ),
        });

      const api = yield* client("anna-secret");
      const scraper = { id: "numbers" };

      expect(yield* api.runs.catalog()).toStrictEqual({
        generation: "generation-v1",
        scrapers: [
          {
            deployedAt: null,
            digest: "worker-v1",
            id: "numbers",
            revision: "v1",
          },
        ],
      });
      expect(yield* api.runs.describe({ params: scraper })).toMatchObject({
        id: "numbers",
      });

      const started = yield* api.runs.run({
        headers: { "idempotency-key": "nightly-1" },
        params: scraper,
        payload: { limit: 2 },
      });

      expect(started.scraper).toBe("numbers");
      expect(
        (yield* api.runs.run({
          headers: { "idempotency-key": "nightly-1" },
          params: scraper,
          payload: { limit: 2 },
        })).resultId
      ).toBe(started.resultId);

      const result = yield* api.runs.result({
        params: { resultId: started.resultId },
      });

      expect(result).toMatchObject({ count: 2, status: "completed" });
      expect(
        yield* api.runs
          .items({ params: { resultId: started.resultId } })
          .pipe(
            Effect.flatMap((items) =>
              items.pipe(Stream.decodeText, Stream.mkString)
            )
          )
      ).toBe('{"price":1}\n{"price":2}\n');
      expect(
        yield* Effect.flip(api.runs.items({ params: { resultId: "missing" } }))
      ).toStrictEqual({ code: "not_found", error: "Not found", status: 404 });

      const listed = yield* api.runs.list({
        params: scraper,
        query: { limit: 10 },
      });

      expect(listed).toStrictEqual({ nextCursor: null, runs: [result] });

      expect(
        yield* Effect.flip(api.runs.describe({ params: { id: "missing" } }))
      ).toStrictEqual({
        code: "unknown_scraper",
        error: "Unknown scraper missing",
        status: 404,
      });
      expect(
        yield* Effect.flip(
          api.runs.run({
            headers: { "idempotency-key": "nightly-1" },
            params: scraper,
            payload: { limit: 3 },
          })
        )
      ).toStrictEqual({
        code: "idempotency_key_reused",
        error: "Idempotency-Key was already used with a different input",
        status: 422,
      });
      expect(
        yield* Effect.flip(
          api.runs.list({ params: scraper, query: { limit: 0 } })
        )
      ).toStrictEqual({
        code: "invalid_limit",
        error: "invalid limit",
        status: 400,
      });
      expect(
        yield* Effect.flip((yield* client("wrong")).runs.catalog())
      ).toStrictEqual({
        code: "unauthorized",
        error: "Unauthorized",
        status: 401,
      });

      const short = (path: string) =>
        serveRuntimeRequest(
          installed,
          "generation-v1",
          new Request(`${baseUrl}${path}`, {
            headers: { authorization: "Bearer anna-secret" },
          }),
          env
        ).pipe(
          Effect.provide(NodeCrypto.layer),
          Effect.flatMap((response) =>
            Effect.promise(response.json.bind(response)).pipe(
              Effect.map((body) => ({ body, status: response.status }))
            )
          )
        );

      expect(yield* short("/scrapers/missing")).toStrictEqual({
        body: {
          code: "unknown_scraper",
          error: "Unknown scraper missing",
        },
        status: 404,
      });
      expect(yield* short("/scrapers/christof%2Fnumbers")).toStrictEqual({
        body: {
          code: "unknown_scraper",
          error: "Unknown scraper christof/numbers",
        },
        status: 404,
      });
    })
  );
});
