import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { RunsApi } from "@scwrap/client/protocol";
import {
  BuildsApi,
  BuildSummary,
  ControllerApi,
  digest,
} from "@scwrap/deploy/protocol";
import { Scraper } from "@scwrap/domain";
import { Effect, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { serveBuildRequest } from "../src/build-route.js";
import { serveDeploymentRequest } from "../src/deployment-http.js";
import { noSourceKept, serveRuntimeRequest } from "../src/runtime.js";
import type { RuntimeEnvironment } from "../src/runtime.js";
import { artifact, harness } from "./deployment-harness.js";
import { ownersIn, promising, resultsIn } from "./results.js";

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

      const deployed = yield* api.deployments.deploy({
        payload: {
          artifact: release,
          deploymentId: "numbers-1",
          expectedGeneration: state.generation,
        },
      });

      expect(deployed).toMatchObject({
        deploymentId: "numbers-1",
        status: "active",
      });
      expect(
        yield* api.deployments.get({ params: { deploymentId: "numbers-1" } })
      ).toStrictEqual(deployed);

      const listed = yield* api.deployments.list({
        query: { include: "deployed,isolation,runs" },
      });

      expect(listed.releases).toMatchObject([
        { digest: release.digest, id: "jakob/numbers", revision: "v1" },
      ]);

      const replaced = yield* api.deployments.deploy({
        payload: {
          artifact: yield* artifact("numbers", "v2"),
          deploymentId: "numbers-2",
          expectedGeneration: listed.generation,
        },
      });

      expect(
        (yield* api.deployments.history()).releases["jakob/numbers"]
      ).toMatchObject([{ deploymentId: "numbers-1", revision: "v1" }]);

      expect(
        yield* api.deployments.deployPlatform({
          payload: {
            clearAliases: true,
            deploymentId: "clear-1",
            expectedGeneration: replaced.generation,
          },
        })
      ).toMatchObject({ deploymentId: "clear-1", status: "active" });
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
          query: { owner: connected.owner },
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
            query: {},
          })
        )
      ).toStrictEqual({
        code: "not_found",
        error: "jakob has no firecrawl connection named gone",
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

  it.effect("BuildsApi submits, polls, reads and deploys builds", () =>
    Effect.gen(function* builds() {
      const h = yield* harness();
      const tokens = yield* admin();
      const release = yield* artifact("numbers", "v1");
      const other = yield* artifact("letters", "v2");
      const concurrent = yield* artifact("unrelated", "v3");
      let race = false;
      const index = new Map<string, typeof BuildSummary.Type>();
      const sources = new Map<string, string>();

      const run = yield* promising();

      const answer = (request: Request) => {
        const { pathname } = new URL(request.url);

        if (request.method === "POST") {
          return Response.json(
            { buildId: "b1", diagnostics: "", status: "running" },
            { status: 202 }
          );
        }

        if (pathname === "/builds/b1/log") {
          return Response.json({
            buildId: "b1",
            diagnostics: "",
            log: "0.0s checked",
            status: "passed",
          });
        }

        if (pathname === "/builds/b3") {
          return Response.json({
            buildId: "b3",
            code: other.code,
            diagnostics: "",
            status: "passed",
          });
        }

        return pathname === "/builds/b1"
          ? Response.json({
              buildId: "b1",
              code: release.code,
              diagnostics: "",
              status: "passed",
            })
          : Response.json(
              { code: "not_found", error: "Unknown build b2" },
              { status: 404 }
            );
      };

      const route = {
        // oxlint-disable-next-line typescript/promise-function-async -- the fake builder answers like a service binding.
        builder: (request: Request) => Promise.resolve(answer(request)),
        builds: {
          // oxlint-disable-next-line typescript/promise-function-async -- the build index lives in a Durable Object, a Promise boundary.
          list: () => Promise.resolve([...index.values()]),
          // oxlint-disable-next-line typescript/promise-function-async -- the build index lives in a Durable Object, a Promise boundary.
          record: (build: Partial<typeof BuildSummary.Type>) => {
            const kept = index.get(build.buildId ?? "");

            index.set(
              build.buildId ?? "",
              Schema.decodeUnknownSync(BuildSummary)({ ...kept, ...build })
            );

            return Promise.resolve();
          },
        },
        // oxlint-disable-next-line typescript/promise-function-async -- the controller is a Durable Object stub, a Promise boundary.
        controller: (request: Request) =>
          run(
            Effect.gen(function* compete() {
              if (race && request.method === "POST") {
                race = false;
                yield* h.service.deploy(
                  JSON.stringify({
                    artifact: concurrent,
                    deploymentId: "concurrent",
                    expectedGeneration: (yield* h.service.catalog()).generation,
                  })
                );
              }

              return yield* serveDeploymentRequest(h.service, request, tokens);
            }).pipe(Effect.orDie)
          ),
        deployers: tokens,
        // oxlint-disable-next-line typescript/promise-function-async -- identify is a sandbox RPC, a Promise boundary.
        identify: (code: string) =>
          Promise.resolve({
            id: code === other.code ? other.id : release.id,
            maxRunDuration: null,
            requirements: [],
            revision: code === other.code ? other.revision : release.revision,
          }),
        sources: {
          // oxlint-disable-next-line typescript/promise-function-async -- the artifact bucket is a Promise boundary.
          get: (key: string) => Promise.resolve(sources.get(key) ?? null),
          // oxlint-disable-next-line typescript/promise-function-async -- the artifact bucket is a Promise boundary.
          put: (key: string, value: string) => {
            sources.set(key, value);

            return Promise.resolve();
          },
        },
        toolchain: "toolchain",
      };

      const client = (bearer: string) =>
        HttpApiClient.makeWith(BuildsApi, {
          baseUrl,
          httpClient: over(bearer, (request) =>
            serveBuildRequest(route, request).pipe(Effect.orDie)
          ),
        });

      const api = yield* client("admin-secret");

      expect(
        yield* api.builds.submit({
          payload: { files: { "numbers.ts": "export default {}" } },
        })
      ).toStrictEqual({ buildId: "b1", diagnostics: "", status: "running" });
      expect(
        yield* api.builds.get({ params: { buildId: "b1" } })
      ).toStrictEqual({
        buildId: "b1",
        diagnostics: "",
        scraper: { id: "jakob/numbers", revision: "v1" },
        status: "passed",
      });
      expect((yield* api.builds.log({ params: { buildId: "b1" } })).log).toBe(
        "0.0s checked"
      );
      expect(
        yield* api.builds.deploy({
          params: { buildId: "b1" },
          payload: { owner: "scwrap" },
        })
      ).toMatchObject({
        deployment: { deploymentId: "build-b1_scwrap", status: "active" },
        scraper: { id: "scwrap/numbers", revision: "v1" },
        status: "passed",
      });
      expect(
        (yield* api.builds.list({ query: { limit: 5 } })).builds.map(
          ({ buildId }) => buildId
        )
      ).toStrictEqual(["b1"]);

      const before = h.remote.uploads;

      const batch = (batchId: string, ...rest: string[]) =>
        api.builds.batch({ payload: { batchId, buildIds: ["b1", ...rest] } });

      expect(yield* Effect.flip(batch("missing", "b2"))).toMatchObject({
        status: 404,
      });
      expect(yield* Effect.flip(batch("duplicate", "b1"))).toMatchObject({
        status: 400,
      });
      expect(h.remote.uploads).toBe(before);

      race = true;
      const active = yield* batch("first", "b3");
      expect(active.status).toBe("active");
      expect(h.remote.uploads).toBe(before + 2);
      expect((yield* h.service.catalog()).releases.map(({ id }) => id)).toEqual(
        ["jakob/letters", "jakob/numbers", "scwrap/numbers", "scwrap/unrelated"]
      );
      expect(yield* batch("first", "b3")).toEqual(active);
      h.remote.loseUpload = true;

      expect(
        yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              artifact: yield* artifact("next", "v4"),
              deploymentId: "interrupted",
              expectedGeneration: active.generation,
            })
          )
        )
      ).toMatchObject({ status: 503 });
      expect(yield* batch("unchanged", "b3")).toEqual({
        generation: active.generation,
        status: "active",
      });
      expect((yield* h.service.catalog()).pendingDeploymentId).toBe(
        "interrupted"
      );
      expect(h.remote.uploads).toBe(before + 3);

      const mixed = yield* api.builds.batch({
        payload: { batchId: "mixed", buildIds: ["b1", "b3"], owner: "scwrap" },
      });

      expect(mixed.status).toBe("active");
      expect(h.remote.uploads).toBe(before + 4);

      const installed = yield* h.service.catalog({ deployed: true });

      expect(installed.pendingDeploymentId).toBeNull();
      expect(installed.releases).toMatchObject([
        { deploymentId: active.deploymentId, id: "jakob/letters" },
        { deploymentId: active.deploymentId, id: "jakob/numbers" },
        { deploymentId: mixed.deploymentId, id: "scwrap/letters" },
        { deploymentId: "interrupted", id: "scwrap/next" },
        { deploymentId: "build-b1_scwrap", id: "scwrap/numbers" },
        { deploymentId: "concurrent", id: "scwrap/unrelated" },
      ]);

      expect(
        yield* Effect.flip(api.builds.get({ params: { buildId: "b2" } }))
      ).toStrictEqual({
        code: "not_found",
        error: "Unknown build b2",
        status: 404,
      });
      expect(
        yield* Effect.flip(api.builds.list({ query: { limit: 500 } }))
      ).toStrictEqual({
        code: "invalid_request",
        error: "limit is a whole number from 1 to 100",
        status: 400,
      });
      expect(
        yield* Effect.flip((yield* client("wrong")).builds.list({ query: {} }))
      ).toStrictEqual({
        code: "unauthorized",
        error: "Unauthorized",
        status: 401,
      });

      const unparsed = yield* serveBuildRequest(
        route,
        new Request(`${baseUrl}/builds?limit=many`, {
          headers: { authorization: "Bearer admin-secret" },
        })
      );

      expect({
        body: yield* Effect.promise(unparsed.json.bind(unparsed)),
        status: unparsed.status,
      }).toStrictEqual({
        body: {
          code: "invalid_request",
          error: "limit is a whole number from 1 to 100",
        },
        status: 400,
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
        "christof/numbers": {
          identity: {
            digest: "worker-v1",
            id: "christof/numbers",
            revision: "v1",
          },
          release: {
            definition,
            stream: () => Stream.make({ price: 1 }, { price: 2 }),
          },
          sharing: "run" as const,
        },
      };

      const results = resultsIn(yield* Ref.make(new Map<string, string>()));
      const owned = yield* ownersIn(results, installed, { immediate: true });

      const env: RuntimeEnvironment = {
        RESULTS: results,
        aliases: { numbers: "christof/numbers" },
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
      const scraper = { name: "numbers", owner: "christof" };

      expect(yield* api.runs.catalog()).toStrictEqual({
        generation: "generation-v1",
        scrapers: [
          {
            deployedAt: null,
            digest: "worker-v1",
            id: "christof/numbers",
            owner: "christof",
            revision: "v1",
            sharing: "run",
          },
        ],
      });
      expect(yield* api.runs.describe({ params: scraper })).toMatchObject({
        id: "christof/numbers",
        sharing: "run",
      });

      const started = yield* api.runs.run({
        headers: { "idempotency-key": "nightly-1" },
        params: scraper,
        payload: { limit: 2 },
      });

      expect(started.scraper).toBe("christof/numbers");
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
      expect(
        yield* api.runs.list({ params: scraper, query: { limit: 10 } })
      ).toStrictEqual({ nextCursor: null, runs: [result] });

      expect(
        yield* Effect.flip(api.runs.source({ params: scraper, query: {} }))
      ).toStrictEqual({
        code: "source_not_found",
        error: noSourceKept("christof/numbers"),
        status: 404,
      });
      expect(
        yield* Effect.flip(
          api.runs.describe({ params: { name: "missing", owner: "christof" } })
        )
      ).toStrictEqual({
        code: "unknown_scraper",
        error: "Unknown scraper",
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

      const short = (path: string, init: RequestInit = {}, against = env) =>
        serveRuntimeRequest(
          installed,
          "generation-v1",
          new Request(`${baseUrl}${path}`, {
            ...init,
            headers: { authorization: "Bearer anna-secret" },
          }),
          against
        ).pipe(
          Effect.provide(NodeCrypto.layer),
          Effect.flatMap((response) =>
            Effect.promise(response.json.bind(response)).pipe(
              Effect.map((body) => ({ body, status: response.status }))
            )
          )
        );

      expect(yield* short("/scrapers/numbers")).toMatchObject({
        body: { id: "christof/numbers" },
        status: 200,
      });
      expect(yield* short("/scrapers/christof%2Fnumbers/runs")).toMatchObject({
        body: { runs: [{ resultId: started.resultId }] },
        status: 200,
      });
      expect(
        yield* short("/scrapers/numbers/run", {
          body: JSON.stringify({ limit: 1 }),
          method: "POST",
        })
      ).toMatchObject({ body: { scraper: "christof/numbers" }, status: 202 });
      expect(yield* short("/scrapers/missing")).toStrictEqual({
        body: {
          code: "unknown_scraper",
          error:
            "Unknown scraper missing: Scraper IDs are <owner>/<name>, such as scwrap/earthquakes",
        },
        status: 404,
      });
      expect(
        yield* short("/scrapers/numbers", {}, { ...env, aliases: {} })
      ).toStrictEqual({
        body: {
          code: "unknown_scraper",
          error:
            "Unknown scraper numbers: Scraper IDs are <owner>/<name>; did you mean christof/numbers?",
        },
        status: 404,
      });
    })
  );
});
