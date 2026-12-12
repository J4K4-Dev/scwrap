// @effect-diagnostics asyncFunction:off -- The fake Worker bindings are Promise-based, as on an instance.
import { describe, expect, it } from "@effect/vitest";
import { createDeployer } from "@scwrap/deploy/client";
import { digest } from "@scwrap/deploy/protocol";
import { Effect, Exit, Fiber, Predicate, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { connectionBinding } from "../src/connection-binding.js";
import { deploymentCloud } from "../src/deployment-cloud.js";
import {
  callerHeader,
  installInstance,
  serveControllerObject,
  serveControllerWorker,
  serveDeploymentRequest,
} from "../src/deployment-http.js";
import {
  DeploymentError,
  deploymentService,
} from "../src/deployment-service.js";
import { answerWhenServed } from "../src/release-served.js";
import { artifact, harness, platform } from "./deployment-harness.js";

const controllerHost = (dashboard: boolean) => ({
  builds: async () => await Promise.resolve(new Response("builds")),
  controller: async (sent: Request) =>
    await Promise.resolve(new Response(`controller ${sent.method}`)),
  dashboard: dashboard
    ? async () => await Promise.resolve(new Response("dashboard"))
    : undefined,
  mcp: async () => await Promise.resolve(new Response("mcp")),
  release: async () => await Promise.resolve(new Response("release")),
});

describe("deploy service", () => {
  it.effect("routes the controller Worker's requests to its bindings", () =>
    Effect.gen(function* controllerWorkerRoutes() {
      const servedBy = Effect.fnUntraced(function* servedBy(
        path: string,
        dashboard?: boolean
      ) {
        const response = yield* serveControllerWorker(
          controllerHost(dashboard ?? true),
          new Request(`https://instance.test${path}`, { method: "DELETE" })
        );

        return response.status === 308
          ? `308 ${response.headers.get("location")}`
          : yield* Effect.promise(async () => await response.text());
      });

      expect(
        yield* Effect.forEach(
          [
            "/builds",
            "/builds/b1/log",
            "/buildsx",
            "/mcp",
            "/mcp/",
            "/dashboard",
            "/dashboard/app.js",
            "/connect",
            "/t/abc",
            "/users/anna",
            "/usersx",
            "/scrapers/scwrap/earthquakes",
          ],
          (path) => servedBy(path)
        )
      ).toStrictEqual([
        "builds",
        "builds",
        "release",
        "mcp",
        "release",
        "308 https://instance.test/dashboard/",
        "dashboard",
        "controller DELETE",
        "controller DELETE",
        "controller DELETE",
        "release",
        "release",
      ]);
      expect(yield* servedBy("/dashboard", false)).toBe("release");
      expect(yield* servedBy("/dashboard/app.js", false)).toBe("release");
    })
  );

  it.effect(
    "rotates a Worker secret under the deployer token, keeps no copy and keeps deploying after it",
    () =>
      Effect.gen(function* rotation() {
        const h = yield* harness();

        const tokens = [
          {
            admin: true,
            name: "default",
            sha256: yield* digest("owner-token"),
            user: "jakob",
          },
        ];

        const rotate = (name: string, value: string, bearer = "owner-token") =>
          serveDeploymentRequest(
            h.service,
            new Request(`https://instance.example/secrets/${name}`, {
              body: value,
              headers: { authorization: `Bearer ${bearer}` },
              method: "PUT",
            }),
            tokens
          );

        const remove = (name: string) =>
          serveDeploymentRequest(
            h.service,
            new Request(`https://instance.example/secrets/${name}`, {
              headers: { authorization: "Bearer owner-token" },
              method: "DELETE",
            }),
            tokens
          );

        const answer = Effect.fnUntraced(function* answer(response: Response) {
          return {
            body: yield* Effect.tryPromise(response.json.bind(response)),
            status: response.status,
          };
        });

        expect(
          yield* answer(yield* rotate("SCRAPER_SETTINGS", "{}", "run-token"))
        ).toStrictEqual({
          body: { code: "unauthorized", error: "Unauthorized" },
          status: 401,
        });
        expect(
          (yield* answer(yield* rotate("DEPLOY_API_TOKEN", "new"))).body
        ).toEqual(expect.objectContaining({ code: "not_found" }));
        expect(
          (yield* answer(yield* rotate("RELEASE_ENV", "{}"))).body
        ).toEqual(expect.objectContaining({ code: "not_found" }));
        expect(
          (yield* answer(yield* rotate("SCRAPER_SETTINGS", ""))).body
        ).toEqual(expect.objectContaining({ code: "invalid_request" }));
        expect((yield* remove("SCRAPER_SETTINGS")).status).toBe(404);
        expect((yield* rotate("RUNNER_TOKEN", "new")).status).toBe(404);
        expect(h.remote.secrets.size).toBe(0);

        h.remote.secrets.set("RUNNER_TOKEN", "retired");

        const removed = yield* remove("RUNNER_TOKEN");

        expect(removed.status).toBe(200);
        expect(h.remote.secrets.has("RUNNER_TOKEN")).toBe(false);

        const rotated = yield* rotate(
          "SCRAPER_SETTINGS",
          '{"catalog":{"SITE_KEY":"rotated-release-secret"}}'
        );

        expect(rotated.status).toBe(200);
        expect(
          yield* Schema.decodeUnknownEffect(
            Schema.Struct({ name: Schema.String, versionId: Schema.String })
          )(yield* Effect.promise(rotated.json.bind(rotated)))
        ).toStrictEqual({
          name: "SCRAPER_SETTINGS",
          versionId: h.remote.current,
        });
        expect(h.remote.secrets.get("SCRAPER_SETTINGS")).toBe(
          '{"catalog":{"SITE_KEY":"rotated-release-secret"}}'
        );
        expect(h.remote.activations.slice(-2)).toEqual([
          "deferred",
          "deferred",
        ]);
        expect(
          [...h.records.values(), ...h.artifacts.values()].some(
            (value) =>
              Schema.is(Schema.String)(value) &&
              value.includes("rotated-release-secret")
          )
        ).toBe(false);

        const deployed = yield* h.service.deploy(
          JSON.stringify({
            artifact: yield* artifact("source", "v1"),
            deploymentId: "after-rotation",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        expect(deployed.phase).toBe("active");
        expect(h.remote.current).toBe(deployed.manifest.versionId);

        h.remote.current = "changed-by-hand";

        expect((yield* rotate("SCRAPER_SETTINGS", "{}")).status).toBe(409);
      })
  );

  it.effect(
    "recovers a connection after losing upload and activation replies without retaining the key",
    () =>
      Effect.gen(function* recoverConnection() {
        const h = yield* harness();
        const owner = { admin: false, name: "anna" };

        const interrupted = yield* deploymentService(h.state, h.store, {
          ...h.cloud,
          uploadSecret: (...args) =>
            h.cloud
              .uploadSecret(...args)
              .pipe(
                Effect.andThen(
                  new DeploymentError({ message: "lost upload", status: 503 })
                )
              ),
        });

        const link = yield* interrupted.requestConnection(
          owner,
          JSON.stringify({ name: "eu", provider: "browser-use" })
        );

        expect(
          (yield* Effect.flip(
            interrupted.completeConnection(link.requestId, "bu-not-stored")
          )).status
        ).toBe(503);
        expect([...h.records.values()].join("")).not.toContain("bu-not-stored");
        h.remote.loseActivation = true;

        const again = yield* deploymentService(h.state, h.store, h.cloud);

        expect((yield* Effect.flip(again.connections)).status).toBe(503);

        const restarted = yield* deploymentService(h.state, h.store, h.cloud);

        expect(yield* restarted.connections).toMatchObject([
          { name: "eu", owner: "anna" },
        ]);
        expect(
          (yield* restarted.connectionLink(link.requestId, owner)).status
        ).toBe("connected");
        expect(h.remote.uploads).toBe(2);
        expect(h.remote.activations).toHaveLength(2);
        expect(h.records.get("rotating")).toBe("null");
        h.remote.loseActivation = true;
        expect(
          (yield* Effect.flip(
            restarted.disconnect(owner, "browser-use", "eu", "anna")
          )).status
        ).toBe(503);
        expect(yield* h.service.connections).toEqual([]);
        expect(h.remote.uploads).toBe(3);
      })
  );

  it.effect(
    "rejects unrelated versions while recovering a rotation and accepts legacy markers",
    () =>
      Effect.gen(function* rotationConflict() {
        const h = yield* harness();

        h.records.set("rotating", JSON.stringify(h.remote.current));
        h.remote.loseActivation = true;
        expect(
          (yield* Effect.flip(h.service.rotate("SCRAPER_SETTINGS", "{}")))
            .status
        ).toBe(503);

        const target = h.remote.current;

        h.remote.current = "outside";
        expect(
          (yield* Effect.flip(h.service.rotate("SCRAPER_SETTINGS", "{}")))
            .status
        ).toBe(409);
        expect(h.remote.current).toBe("outside");
        h.remote.current = target;

        const deployed = yield* h.service.deploy(
          JSON.stringify({
            artifact: yield* artifact("after", "v1"),
            deploymentId: "after-recovery",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        expect(deployed.phase).toBe("active");
      })
  );

  it.effect(
    "inspects and caches an older bundle without relying on its source",
    () =>
      Effect.gen(function* inspectRetained() {
        const h = yield* harness();
        const release = yield* artifact("quotes", "v1");
        const anna = { admin: false, name: "anna/default", user: "anna" };

        const installed = yield* h.service.deploy(
          JSON.stringify({
            artifact: release,
            deploymentId: "private",
            expectedGeneration: h.initial.manifest.generation,
          }),
          anna
        );

        const service = yield* deploymentService(h.state, h.store, h.cloud, {
          active: Effect.succeed([]),
          requirements: (code) => {
            expect(code).toBe(release.code);

            return Effect.succeed([{ name: "eu", provider: "browser-use" }]);
          },
          stop: () => Effect.void,
        });

        const share = JSON.stringify({
          deploymentId: "share",
          expectedGeneration: installed.manifest.generation,
          share: "anna/quotes",
          sharing: "run",
        });

        expect(
          (yield* Effect.flip(service.deploy(share, anna))).message
        ).toContain('browser-use "eu"');
        expect(
          (yield* Effect.flip(h.service.deploy(share, anna))).message
        ).toContain('browser-use "eu"');
      })
  );

  it.effect("refuses an artifact that no longer matches its digest", () =>
    Effect.gen(function* tampered() {
      const h = yield* harness();
      const release = yield* artifact("source", "v1");

      yield* h.service.deploy(
        JSON.stringify({
          artifact: release,
          deploymentId: "honest",
          expectedGeneration: h.initial.manifest.generation,
        })
      );

      const { generation } = yield* h.service.catalog();
      h.artifacts.set(`releases/${release.digest}.mjs`, "export const evil=1;");

      const refused = yield* Effect.flip(
        h.service.deploy(
          JSON.stringify({
            artifact: yield* artifact("second", "v2"),
            deploymentId: "after-tamper",
            expectedGeneration: generation,
          })
        )
      );

      expect(refused.status).toBe(503);
      expect(refused.message).toContain("does not match its digest");
    })
  );

  it.effect(
    "reads deployed releases and platform metadata through the SDK client",
    () =>
      Effect.gen(function* sdkDeploymentRead() {
        const h = yield* harness();
        const release = yield* artifact("source", "v3");

        const activated = yield* h.service.deploy(
          JSON.stringify({
            artifact: release,
            deploymentId: "sdk-read",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        const token = Redacted.make("owner-token");

        const tokens = [
          {
            admin: true,
            name: "default",
            sha256: yield* digest(Redacted.value(token)),
            user: "jakob",
          },
        ];

        const transport = HttpClient.make((request) =>
          HttpClientRequest.toWeb(request).pipe(
            Effect.flatMap((web) =>
              serveDeploymentRequest(h.service, web, tokens)
            ),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, response)
            ),
            Effect.orDie
          )
        );

        const state = yield* createDeployer({
          instance: "https://instance.example/",
          token,
        })
          .readDeployments()
          .pipe(Effect.provideService(HttpClient.HttpClient, transport));

        expect(state.generation).toBe(activated.manifest.generation);
        expect(state.releases).toEqual([
          {
            digest: release.digest,
            id: "scwrap/source",
            isolation: "dynamic-worker",
            revision: "v3",
            sharing: "run",
          },
        ]);
        expect(state).toMatchObject({ pendingDeploymentId: null });
        expect(state).toHaveProperty(
          "platformDigest",
          expect.stringMatching(/^[a-f0-9]{64}$/u)
        );
      })
  );

  it.effect(
    "records who deployed each Release and when, and lists the Releases a deploy replaced newest first",
    () =>
      Effect.gen(function* introspection() {
        const h = yield* harness();

        const tokens = [
          {
            admin: true,
            name: "ci",
            sha256: yield* digest("ci-secret"),
            user: "jakob",
          },
          {
            admin: true,
            name: "laptop",
            sha256: yield* digest("laptop-secret"),
            user: "jakob",
          },
        ];

        const read = (path: string, secret: string) =>
          serveDeploymentRequest(
            h.service,
            new Request(`https://instance.example${path}`, {
              headers: { authorization: `Bearer ${secret}` },
            }),
            tokens
          ).pipe(
            Effect.flatMap((response) =>
              Effect.tryPromise(response.json.bind(response))
            )
          );

        const post = (
          secret: string,
          command: Readonly<Record<string, Schema.Json>>
        ) =>
          serveDeploymentRequest(
            h.service,
            new Request("https://instance.example/deployments", {
              body: JSON.stringify(command),
              headers: { authorization: `Bearer ${secret}` },
              method: "POST",
            }),
            tokens
          );

        const v1 = yield* artifact("source", "v1");
        const v2 = yield* artifact("source", "v2");
        const v3 = yield* artifact("source", "v3");

        for (const [release, secret, id] of [
          [v1, "ci-secret", "one"],
          [v2, "laptop-secret", "two"],
          [v3, "ci-secret", "three"],
        ] as const) {
          yield* post(secret, {
            artifact: release,
            deploymentId: id,
            expectedGeneration: (yield* h.service.catalog()).generation,
          });
        }

        expect(
          yield* read("/deployments?include=deployed", "laptop-secret")
        ).toMatchObject({
          releases: [
            {
              deployedAt: 0,
              deployedBy: "ci",
              deploymentId: "three",
              digest: v3.digest,
              revision: "v3",
            },
          ],
        });
        expect(yield* read("/deployments/history", "ci-secret")).toEqual({
          platforms: [],
          releases: {
            "jakob/source": [
              {
                deployedAt: 0,
                deployedBy: "laptop",
                deploymentId: "two",
                digest: v2.digest,
                id: "jakob/source",
                revision: "v2",
              },
              {
                deployedAt: 0,
                deployedBy: "ci",
                deploymentId: "one",
                digest: v1.digest,
                id: "jakob/source",
                revision: "v1",
              },
            ],
          },
        });
      })
  );

  it.effect(
    "refuses an artifact uploaded from outside the instance but installs its own build handoff and an outside removal",
    () =>
      Effect.gen(function* outsideUpload() {
        const h = yield* harness();

        const tokens = [
          {
            admin: true,
            name: "default",
            sha256: yield* digest("owner"),
            user: "jakob",
          },
        ];

        const internal = { authorization: "Bearer owner" };
        const external = { ...internal, [callerHeader]: "external" };

        const post = Effect.fnUntraced(function* post(
          command: Readonly<Record<string, Schema.Json>>,
          headers: Readonly<Record<string, string>>
        ) {
          const state = yield* h.service.catalog();

          const response = yield* serveDeploymentRequest(
            h.service,
            new Request("https://instance.example/deployments", {
              body: JSON.stringify({
                ...command,
                expectedGeneration: state.generation,
              }),
              headers,
              method: "POST",
            }),
            tokens
          );

          return response.status;
        });

        expect(
          yield* post(
            {
              artifact: yield* artifact("built", "v1"),
              deploymentId: "build-1",
            },
            internal
          )
        ).toBe(200);
        expect(
          yield* post(
            {
              artifact: yield* artifact("uploaded", "v1"),
              deploymentId: "upload",
            },
            external
          )
        ).toBe(400);
        expect(
          yield* post(
            {
              artifacts: [
                { artifact: yield* artifact("uploaded", "v1"), owner: "jakob" },
              ],
              deploymentId: "upload-batch",
            },
            external
          )
        ).toBe(400);
        expect(
          (yield* h.service.catalog()).releases.map((release) => release.id)
        ).toEqual(["jakob/built"]);
        expect(
          yield* post(
            { deploymentId: "removal", remove: "jakob/built" },
            external
          )
        ).toBe(200);
        expect((yield* h.service.catalog()).releases).toEqual([]);
      })
  );

  it.effect(
    "lets active Runs finish on their version unless a deploy is forced, which stops them before it activates",
    () =>
      Effect.gen(function* drainingDeploys() {
        const h = yield* harness();
        const steps: string[] = [];

        const service = yield* deploymentService(
          h.state,
          h.store,
          {
            ...h.cloud,
            activate: (versionId, codeUpdate) =>
              Effect.sync(() => steps.push(`activate ${codeUpdate}`)).pipe(
                Effect.andThen(h.cloud.activate(versionId, codeUpdate))
              ),
          },
          {
            active: Effect.succeed([
              { scraper: "alpha" },
              { scraper: "beta" },
              { scraper: "alpha" },
            ]),
            stop: (reason) => Effect.sync(() => steps.push(`stop ${reason}`)),
          }
        );

        expect(yield* service.activeRuns).toEqual([
          { count: 2, scraper: "alpha" },
          { count: 1, scraper: "beta" },
        ]);

        const drained = yield* service.deploy(
          JSON.stringify({
            artifact: yield* artifact("alpha", "v2"),
            deploymentId: "drained",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        expect(steps).toEqual(["activate deferred"]);

        yield* service.deploy(
          JSON.stringify({
            artifact: yield* artifact("alpha", "v3"),
            deploymentId: "forced",
            expectedGeneration: drained.manifest.generation,
            force: true,
          })
        );

        expect(steps).toEqual([
          "activate deferred",
          expect.stringMatching(/^stop Run stopped by deploy forced /u),
          "activate immediate",
        ]);
      })
  );

  it.effect(
    "removes one installed release from the next Worker version and refuses a release that is not installed",
    () =>
      Effect.gen(function* removal() {
        const h = yield* harness();
        const kept = yield* artifact("kept", "v1");
        const removed = yield* artifact("removed", "v2");

        const first = yield* h.service.deploy(
          JSON.stringify({
            artifact: kept,
            deploymentId: "kept",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        const both = yield* h.service.deploy(
          JSON.stringify({
            artifact: removed,
            deploymentId: "removed",
            expectedGeneration: first.manifest.generation,
          })
        );

        const token = Redacted.make("owner-token");

        const tokens = [
          {
            admin: true,
            name: "default",
            sha256: yield* digest(Redacted.value(token)),
            user: "jakob",
          },
        ];

        const transport = HttpClient.make((request) =>
          HttpClientRequest.toWeb(request).pipe(
            Effect.flatMap((web) =>
              serveDeploymentRequest(h.service, web, tokens)
            ),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, response)
            ),
            Effect.orDie
          )
        );

        const deployer = createDeployer({
          instance: "https://instance.example",
          token,
        });

        const status = yield* deployer
          .submit({
            deploymentId: "remove",
            expectedGeneration: both.manifest.generation,
            remove: "removed",
          })
          .pipe(Effect.provideService(HttpClient.HttpClient, transport));

        expect(status.status).toBe("active");
        expect(h.remote.current).toBe(status.versionId);

        const catalog = yield* h.service.catalog();

        expect(catalog.releases.map((release) => release.id)).toEqual([
          "scwrap/kept",
        ]);

        const installed = [...h.versions.values()]
          .find((version) => version.id === status.versionId)
          ?.modules.find(
            (module) => module.name === "installed-releases.mjs"
          )?.content;

        expect(installed).toContain(kept.digest);
        expect(installed).not.toContain(removed.digest);

        const again = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              deploymentId: "remove-again",
              expectedGeneration: catalog.generation,
              remove: "removed",
            })
          )
        );

        expect(again.status).toBe(404);

        const platformRoute = yield* serveDeploymentRequest(
          h.service,
          new Request("https://instance/platform-deployments", {
            body: JSON.stringify({
              deploymentId: "remove-platform",
              expectedGeneration: catalog.generation,
              remove: "kept",
            }),
            headers: { authorization: `Bearer ${Redacted.value(token)}` },
            method: "POST",
          }),
          tokens
        );

        expect(platformRoute.status).toBe(400);
        expect((yield* h.service.catalog()).releases).toHaveLength(1);
      })
  );

  it.effect(
    "accepts a platform above 16 MiB while rejecting requests above 32 MiB",
    () =>
      Effect.gen(function* largePlatform() {
        const h = yield* harness();

        const body = JSON.stringify({
          deploymentId: "large-platform",
          expectedGeneration: h.initial.manifest.generation,
          platform: {
            ...platform,
            modules: [
              ...platform.modules,
              {
                content: `export const padding=${JSON.stringify("x".repeat(17 * 1024 * 1024))};`,
                name: "padding.mjs",
              },
            ],
          },
        });

        const token = Redacted.make("owner-token");

        const tokens = [
          {
            admin: true,
            name: "default",
            sha256: yield* digest(Redacted.value(token)),
            user: "jakob",
          },
        ];

        const request = (value: string) =>
          new Request("https://instance/platform-deployments", {
            body: value,
            headers: { authorization: `Bearer ${Redacted.value(token)}` },
            method: "POST",
          });

        const accepted = yield* serveDeploymentRequest(
          h.service,
          request(body),
          tokens
        );

        expect(accepted.status).toBe(200);
        expect(
          yield* Effect.promise(accepted.json.bind(accepted))
        ).toMatchObject({
          status: "active",
        });

        const rejected = yield* serveDeploymentRequest(
          h.service,
          request(`${"é".repeat(16 * 1024 * 1024)}x`),
          tokens
        );

        expect(rejected.status).toBe(413);
        expect(yield* Effect.promise(rejected.json.bind(rejected))).toEqual({
          code: "too_large",
          error: "Request body too large",
        });

        const missing = yield* serveDeploymentRequest(
          h.service,
          new Request("https://instance/platform-deployments/check", {
            headers: { authorization: "Bearer owner-token" },
            method: "POST",
          }),
          tokens
        );

        expect(missing.status).toBe(400);
        expect(yield* Effect.promise(missing.json.bind(missing))).toEqual({
          code: "invalid_request",
          error: "Missing request body",
        });
      })
  );

  it.effect(
    "a rejected upload leaves the previous deployment usable and can be retried under its ID or corrected under a new one",
    () =>
      Effect.gen(function* rejection() {
        const h = yield* harness();

        const rejected = yield* deploymentService(h.state, h.store, {
          ...h.cloud,
          upload: () =>
            Effect.fail(
              new DeploymentError({ message: "invalid module", status: 400 })
            ),
        });

        const command = JSON.stringify({
          artifact: yield* artifact("source", "bad"),
          deploymentId: "rejected",
          expectedGeneration: h.initial.manifest.generation,
        });

        const result = yield* Effect.flip(rejected.deploy(command));

        expect(result.status).toBe(400);
        expect((yield* h.service.catalog()).pendingDeploymentId).toBeNull();
        expect(h.remote.current).toBe(h.initial.manifest.versionId);
        expect((yield* Effect.flip(h.service.status("rejected"))).status).toBe(
          422
        );
        expect((yield* Effect.flip(rejected.deploy(command))).status).toBe(400);

        const retried = yield* h.service.deploy(command);

        expect(retried.phase).toBe("active");
        expect(h.remote.current).toBe(retried.manifest.versionId);
        expect(retried.manifest.versionId).not.toBe(
          h.initial.manifest.versionId
        );

        const corrected = yield* h.service.deploy(
          JSON.stringify({
            artifact: yield* artifact("source", "good"),
            deploymentId: "corrected",
            expectedGeneration: retried.manifest.generation,
          })
        );

        expect(corrected.phase).toBe("active");
      })
  );

  it.effect(
    "installer bootstraps a fresh Worker once with public URLs off and resumes a lost upgrade without a duplicate command",
    () =>
      Effect.gen(function* installerRecovery() {
        const h = yield* harness();
        const activity = { commands: 0, fresh: true, loseResponse: false };
        const bootstrapped: Schema.Json[] = [];
        const subdomains: unknown[] = [];
        const token = Redacted.make("instance-token");

        const tokens = [
          {
            admin: true,
            name: "default",
            sha256: yield* digest(Redacted.value(token)),
            user: "jakob",
          },
        ];

        const client = HttpClient.make((request, url) =>
          Effect.gen(function* transport() {
            if (url.hostname === "api.cloudflare.com") {
              if (
                request.method === "POST" &&
                url.pathname.endsWith("/subdomain") &&
                Predicate.isTagged(request.body, "Uint8Array")
              ) {
                subdomains.push(
                  JSON.parse(new TextDecoder().decode(request.body.body))
                );

                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ result: {} })
                );
              }

              if (
                request.method === "PUT" &&
                Predicate.isTagged(request.body, "FormData")
              ) {
                const metadata = yield* Schema.decodeUnknownEffect(
                  Schema.instanceOf(Blob)
                )(request.body.formData.get("metadata")).pipe(Effect.orDie);

                bootstrapped.push(
                  yield* Schema.decodeEffect(
                    Schema.fromJsonString(Schema.Json)
                  )(yield* Effect.promise(metadata.text.bind(metadata))).pipe(
                    Effect.orDie
                  )
                );

                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ result: { id: "bootstrap" } })
                );
              }

              expect(request.method).toBe("GET");

              if (url.pathname.endsWith("/settings") && activity.fresh) {
                activity.fresh = false;

                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({}, { status: 404 })
                );
              }

              const result = url.pathname.endsWith("/settings")
                ? {}
                : {
                    deployments: [
                      {
                        versions: [
                          { percentage: 100, version_id: h.remote.current },
                        ],
                      },
                    ],
                  };

              return HttpClientResponse.fromWeb(
                request,
                Response.json({ result })
              );
            }

            const web = yield* HttpClientRequest.toWeb(request).pipe(
              Effect.orDie
            );

            const response = yield* serveDeploymentRequest(
              h.service,
              web,
              tokens
            );

            if (request.method === "POST") {
              activity.commands += 1;

              if (activity.loseResponse) {
                activity.loseResponse = false;

                return HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    { error: "Activation not yet confirmed" },
                    { status: 503 }
                  )
                );
              }
            }

            return HttpClientResponse.fromWeb(request, response);
          })
        );

        const options = {
          accountId: "account",
          adminToken: token,
          bootstrapSecrets: {},
          instanceUrl: "https://instance.example",
          platform,
          token: Redacted.make("cloud-token"),
          workerName: "isolated-instance",
        };

        const unchanged = yield* installInstance(options).pipe(
          Effect.provideService(HttpClient.HttpClient, client)
        );

        expect(unchanged.generation).toBe(h.initial.manifest.generation);
        expect(activity.commands).toBe(0);
        expect(bootstrapped).toHaveLength(1);
        expect(bootstrapped[0]).toMatchObject({
          migrations: { new_sqlite_classes: ["Runner"], new_tag: "v1" },
        });
        expect(bootstrapped[0]).not.toHaveProperty("migrations.tag");
        expect(subdomains).toEqual([
          { enabled: false, previews_enabled: false },
        ]);

        const upgraded = {
          ...options,
          platform: {
            ...platform,
            modules: [
              ...platform.modules,
              { content: "export const n=2", name: "extra.mjs" },
            ],
          },
        };

        activity.loseResponse = true;
        expect(
          yield* Effect.flip(
            installInstance(upgraded).pipe(
              Effect.provideService(HttpClient.HttpClient, client)
            )
          )
        ).toMatchObject({
          message:
            'Instance deployment request returned HTTP 503: {"error":"Activation not yet confirmed"}',
          status: 503,
        });

        const recovered = yield* installInstance(upgraded).pipe(
          Effect.provideService(HttpClient.HttpClient, client)
        );

        expect(recovered.platformDigest).not.toBe(unchanged.platformDigest);
        expect(recovered.versionId).toBe(h.remote.current);
        expect(activity.commands).toBe(1);
        expect(bootstrapped).toHaveLength(1);
        expect(subdomains).toHaveLength(3);
      })
  );

  it.effect(
    "uploads immutable versions with inherited secrets, and migrations only at bootstrap or through a non-versioned deploy, from the bootstrap state of a Worker that predates migration tags",
    () =>
      Effect.gen(function* uploadMetadata() {
        const bodies: Schema.Json[] = [];
        const calls: string[] = [];
        let scriptTag: string | null = "v1";

        const client = HttpClient.make((request) =>
          Effect.gen(function* transport() {
            expect(request.headers.authorization).toBe("Bearer cloud-token");
            calls.push(`${request.method} ${request.url}`);

            if (request.method === "GET" && request.url.endsWith("/secrets")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  result: [
                    { name: "RELEASE_ENV", type: "secret_text" },
                    { name: "BROWSER_USE_API_KEY", type: "secret_text" },
                    { name: "TRACES", type: "secrets_store_secret" },
                  ],
                })
              );
            }

            if (request.method === "GET") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  result: [
                    { id: "other", migration_tag: null },
                    { id: "isolated", migration_tag: scriptTag },
                  ],
                })
              );
            }

            if (Predicate.isTagged(request.body, "Uint8Array")) {
              bodies.push(
                yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
                  new TextDecoder().decode(request.body.body)
                ).pipe(Effect.orDie)
              );

              return HttpClientResponse.fromWeb(request, Response.json({}));
            }

            if (!Predicate.isTagged(request.body, "FormData")) {
              return yield* Effect.die("Expected multipart Worker upload");
            }

            const metadata = request.body.formData.get("metadata");
            expect(metadata).not.toBeNull();

            const file = yield* Schema.decodeUnknownEffect(
              Schema.instanceOf(Blob)
            )(metadata).pipe(Effect.orDie);

            const text = yield* Effect.promise(file.text.bind(file));
            bodies.push(
              yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
                text
              ).pipe(Effect.orDie)
            );

            return HttpClientResponse.fromWeb(
              request,
              Response.json({ result: { id: "version-id" } })
            );
          })
        );

        const cloud = yield* deploymentCloud({
          accountId: "account",
          token: Redacted.make("cloud-token"),
          workerName: "isolated",
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

        const scripts =
          "https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/isolated";

        const metadata = {
          bindings: [
            { bucket_name: "isolated", name: "RESULTS", type: "r2_bucket" },
          ],
          migrations: {
            new_sqlite_classes: ["Runner"],
            new_tag: "v1",
          },
        };

        yield* cloud.bootstrap(
          { ...platform, metadata },
          platform.modules,
          "initial",
          { INSTANCE_TOKEN: Redacted.make("owner-secret") }
        );
        expect(
          yield* cloud.upload(
            { ...platform, metadata },
            platform.modules,
            "update"
          )
        ).toBe("version-id");
        expect(bodies[0]).toMatchObject({
          annotations: { "workers/tag": "initial" },
          bindings: [
            ...metadata.bindings,
            {
              name: "INSTANCE_TOKEN",
              text: "owner-secret",
              type: "secret_text",
            },
          ],
          migrations: metadata.migrations,
        });
        expect(bodies[1]).toMatchObject({
          annotations: { "workers/tag": "update" },
          keep_bindings: ["secret_text"],
        });
        expect(bodies[1]).not.toHaveProperty("migrations");
        expect(JSON.stringify(bodies[1])).not.toContain("owner-secret");

        const migration = {
          new_tag: "v2",
          old_tag: "v1",
          steps: [{ new_sqlite_classes: ["Extra"] as const }],
        };

        yield* cloud.migrate(
          {
            ...platform,
            metadata: {
              ...metadata,
              migrations: [{ new_sqlite_classes: ["Extra"], tag: "v2" }],
            },
          },
          platform.modules,
          "add-class",
          migration
        );
        expect(bodies[2]).toMatchObject({
          annotations: { "workers/tag": "add-class" },
          code_update_strategy: { max_delay: 900, mode: "deferred" },
          keep_bindings: ["secret_text"],
          migrations: migration,
        });
        expect(JSON.stringify(bodies[2])).not.toContain("owner-secret");
        expect(calls.map((call) => call.split("?")[0])).toEqual([
          `PUT ${scripts}`,
          `POST ${scripts}/versions`,
          "GET https://api.cloudflare.com/client/v4/accounts/account/workers/scripts",
          `PUT ${scripts}`,
        ]);

        yield* cloud.activate("version-id", "deferred");
        yield* cloud.activate("version-id", "immediate");
        expect(bodies.slice(3)).toEqual([
          {
            code_update_strategy: { max_delay: 900, mode: "deferred" },
            strategy: "percentage",
            versions: [{ percentage: 100, version_id: "version-id" }],
          },
          {
            code_update_strategy: { mode: "immediate" },
            strategy: "percentage",
            versions: [{ percentage: 100, version_id: "version-id" }],
          },
        ]);
        bodies.splice(3);
        calls.splice(4);

        scriptTag = null;

        yield* cloud.migrate(platform, platform.modules, "untagged", migration);
        expect(bodies[3]).toMatchObject({
          migrations: { new_tag: "v2", steps: migration.steps },
        });
        expect(bodies[3]).not.toHaveProperty("migrations.old_tag");

        yield* cloud.migrate(platform, platform.modules, "untagged-v2", {
          ...migration,
          new_tag: "v3",
          old_tag: "v2",
        });
        expect(bodies[4]).toMatchObject({
          migrations: { new_tag: "v3", old_tag: "v2" },
        });

        const secretPlatform = { ...platform, metadata };

        expect(
          yield* cloud.uploadSecret(
            secretPlatform,
            platform.modules,
            "rotate",
            "RELEASE_ENV",
            "{}"
          )
        ).toBe("version-id");
        yield* cloud.uploadSecret(
          secretPlatform,
          platform.modules,
          "retire",
          "BROWSER_USE_API_KEY",
          null
        );

        for (const body of bodies.slice(5)) {
          expect(body).not.toHaveProperty("keep_bindings");
          expect(body).not.toHaveProperty("migrations");
        }

        expect(bodies[5]).toMatchObject({
          annotations: { "workers/tag": "rotate" },
          bindings: [
            ...metadata.bindings,
            { name: "BROWSER_USE_API_KEY", type: "inherit" },
            { name: "RELEASE_ENV", text: "{}", type: "secret_text" },
          ],
        });
        expect(bodies[6]).toMatchObject({
          bindings: [
            ...metadata.bindings,
            { name: "RELEASE_ENV", type: "inherit" },
          ],
        });
        expect(calls.slice(-4).map((call) => call.split("?")[0])).toEqual([
          `GET ${scripts}/secrets`,
          `POST ${scripts}/versions`,
          `GET ${scripts}/secrets`,
          `POST ${scripts}/versions`,
        ]);
      })
  );

  it.effect(
    "preserves other releases and old bytes through single-scraper and platform updates",
    () =>
      Effect.gen(function* isolation() {
        const h = yield* harness();
        const first = yield* artifact("earthquakes", "v1");

        const browser = yield* artifact("rendered", "browser-v1");

        const a = yield* h.service.deploy(
          JSON.stringify({
            artifact: first,
            deploymentId: "a",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        const b = yield* h.service.deploy(
          JSON.stringify({
            artifact: browser,
            deploymentId: "b",
            expectedGeneration: a.manifest.generation,
          })
        );

        const next = yield* artifact("earthquakes", "v2");

        const c = yield* h.service.deploy(
          JSON.stringify({
            artifact: next,
            deploymentId: "c",
            expectedGeneration: b.manifest.generation,
          })
        );

        const d = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "upgrade",
            expectedGeneration: c.manifest.generation,
            platform: {
              ...platform,
              modules: [
                ...platform.modules,
                { content: "export const x=2", name: "extra.mjs" },
              ],
            },
          })
        );

        expect(d.manifest.releases).toEqual([
          {
            deployedAt: 0,
            deployedBy: null,
            deploymentId: "c",
            digest: next.digest,
            id: "scwrap/earthquakes",
            isolation: "dynamic-worker",
            revision: "v2",
            sharing: "run",
          },
          {
            deployedAt: 0,
            deployedBy: null,
            deploymentId: "b",
            digest: browser.digest,
            id: "scwrap/rendered",
            isolation: "dynamic-worker",
            revision: "browser-v1",
            sharing: "run",
          },
        ]);
        expect(d.manifest.generation).not.toBe(c.manifest.generation);
        expect(h.artifacts.get(`releases/${first.digest}.mjs`)).toBe(
          first.code
        );
        expect(h.artifacts.get(`releases/${browser.digest}.mjs`)).toBe(
          browser.code
        );
        const uploaded = [...h.versions.values()].at(-1)?.modules;
        expect(
          uploaded?.find((module) => module.name === "installed-releases.mjs")
            ?.content
        ).toContain("identity:");
      })
  );

  it.effect(
    "serializes competing commands and rejects stale or reused identities",
    () =>
      Effect.gen(function* competing() {
        const h = yield* harness();
        const a = yield* artifact("first", "a");
        const b = yield* artifact("second", "b");

        const commands = [a, b].map((release) =>
          JSON.stringify({
            artifact: release,
            deploymentId: release.id,
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        const results = yield* Effect.all(
          commands.map((body) => Effect.exit(h.service.deploy(body))),
          { concurrency: "unbounded" }
        );

        expect(results.filter(Exit.isSuccess)).toHaveLength(1);
        expect((yield* h.service.catalog()).releases).toHaveLength(1);
        const winner = results.find(Exit.isSuccess)?.value;
        expect(winner).toBeDefined();
        const repeat = yield* h.service.deploy(commands[0] ?? "");
        expect(repeat.manifest.versionId).toBe(winner?.manifest.versionId);
        expect(h.remote.uploads).toBe(2);

        const conflict = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              artifact: b,
              deploymentId: "first",
              expectedGeneration: h.initial.manifest.generation,
            })
          )
        );

        expect(conflict.status).toBe(409);
      })
  );

  it.effect(
    "recovers lost upload and activation responses after controller recreation without reupload",
    () =>
      Effect.gen(function* recovery() {
        const h = yield* harness();
        const release = yield* artifact("source", "v1");
        h.remote.loseUpload = true;

        const failed = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              artifact: release,
              deploymentId: "lost-upload",
              expectedGeneration: h.initial.manifest.generation,
            })
          )
        );

        expect(failed.status).toBe(503);
        const recreated = yield* deploymentService(h.state, h.store, h.cloud);
        h.remote.loseActivation = true;
        expect(
          (yield* Effect.flip(recreated.status("lost-upload"))).status
        ).toBe(503);
        const again = yield* deploymentService(h.state, h.store, h.cloud);
        const reconciled = yield* again.status("lost-upload");
        expect(reconciled?.phase).toBe("active");
        expect(reconciled?.manifest.versionId).toBe(h.remote.current);
        expect(h.remote.uploads).toBe(2);
        expect((yield* again.catalog()).pendingDeploymentId).toBeNull();
      })
  );

  it.effect(
    "uploads again when a failed upload left no Worker version, and blocks other deploys until then",
    () =>
      Effect.gen(function* unfinishedUpload() {
        const h = yield* harness();

        const failing = yield* deploymentService(h.state, h.store, {
          ...h.cloud,
          upload: () =>
            Effect.fail(
              new DeploymentError({ message: "bad gateway", status: 502 })
            ),
        });

        const command = JSON.stringify({
          artifact: yield* artifact("source", "v1"),
          deploymentId: "unfinished",
          expectedGeneration: h.initial.manifest.generation,
        });

        expect((yield* Effect.flip(failing.deploy(command))).status).toBe(502);
        expect((yield* h.service.catalog()).pendingDeploymentId).toBe(
          "unfinished"
        );

        const other = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              artifact: yield* artifact("other", "v1"),
              deploymentId: "other",
              expectedGeneration: h.initial.manifest.generation,
            })
          )
        );

        expect(other.status).toBe(409);

        const finished = yield* h.service.deploy(command);

        expect(finished.phase).toBe("active");
        expect(h.remote.current).toBe(finished.manifest.versionId);
        expect(h.remote.uploads).toBe(2);
        expect((yield* h.service.catalog()).pendingDeploymentId).toBeNull();
      })
  );

  it.effect(
    "waits for Cloudflare's current deployment to catch up and still rejects a Worker changed outside the controller",
    () =>
      Effect.gen(function* readLag() {
        const h = yield* harness();

        const command = Effect.fn("command")(function* command(
          id: string,
          expectedGeneration: string | null
        ) {
          return JSON.stringify({
            artifact: yield* artifact(id, "v1"),
            deploymentId: id,
            expectedGeneration,
          });
        });

        const afterAMinute = Effect.fn("afterAMinute")(function* afterAMinute<
          A,
          E,
        >(effect: Effect.Effect<A, E>) {
          const fiber = yield* Effect.forkChild(effect);

          yield* TestClock.withLive(Effect.sleep("1 millis")).pipe(
            Effect.andThen(TestClock.adjust("2 seconds")),
            Effect.repeat({ times: 30 })
          );

          return yield* Fiber.join(fiber);
        });

        h.remote.activationLag = 5;

        const confirmed = yield* afterAMinute(
          h.service.deploy(
            yield* command("confirmed-late", h.initial.manifest.generation)
          )
        );

        expect(confirmed.phase).toBe("active");
        expect(h.remote.current).toBe(confirmed.manifest.versionId);

        h.remote.activationLag = 0;
        h.remote.stale = h.initial.manifest.versionId ?? "";
        h.remote.staleReads = 5;

        const stale = yield* afterAMinute(
          h.service.deploy(
            yield* command("stale-read", confirmed.manifest.generation)
          )
        );

        expect(stale.phase).toBe("active");
        expect(h.remote.current).toBe(stale.manifest.versionId);

        h.remote.current = "foreign";

        const foreign = yield* afterAMinute(
          Effect.flip(
            h.service.deploy(
              yield* command("foreign", stale.manifest.generation)
            )
          )
        );

        expect(foreign).toMatchObject({
          message: "Worker changed outside the deployment controller",
          status: 409,
        });
        expect(h.remote.current).toBe("foreign");
      })
  );

  it.effect(
    "rejects unauthorized commands and invalid artifacts before changing deployment state",
    () =>
      Effect.gen(function* validation() {
        const h = yield* harness();
        const release = yield* artifact("source", "v1");

        const body = JSON.stringify({
          artifact: { ...release, code: "tampered" },
          deploymentId: "bad",
          expectedGeneration: h.initial.manifest.generation,
        });

        const unauthorized = yield* serveDeploymentRequest(
          h.service,
          new Request("https://instance/deployments", { body, method: "POST" }),
          [
            {
              admin: true,
              name: "default",
              sha256: yield* digest("owner-token"),
              user: "jakob",
            },
          ]
        );

        expect(unauthorized.status).toBe(401);

        const rejected = yield* serveDeploymentRequest(
          h.service,
          new Request("https://instance/deployments", {
            body,
            headers: { authorization: "Bearer owner-token" },
            method: "POST",
          }),
          [
            {
              admin: true,
              name: "default",
              sha256: yield* digest("owner-token"),
              user: "jakob",
            },
          ]
        );

        expect(rejected.status).toBe(400);

        const misrouted = yield* serveDeploymentRequest(
          h.service,
          new Request("https://instance/platform-deployments", {
            body: JSON.stringify({
              artifact: release,
              deploymentId: "misrouted",
              expectedGeneration: h.initial.manifest.generation,
            }),
            headers: { authorization: "Bearer owner-token" },
            method: "POST",
          }),
          [
            {
              admin: true,
              name: "default",
              sha256: yield* digest("owner-token"),
              user: "jakob",
            },
          ]
        );

        expect(misrouted.status).toBe(400);
        expect((yield* h.service.catalog()).generation).toBe(
          h.initial.manifest.generation
        );
        expect(h.remote.uploads).toBe(1);
        expect(
          (yield* Effect.flip(
            h.service.deploy(
              JSON.stringify({
                deploymentId: "secret",
                expectedGeneration: h.initial.manifest.generation,
                platform: {
                  ...platform,
                  metadata: {
                    bindings: [
                      {
                        name: "TOKEN",
                        text: "never-store",
                        type: "secret_text",
                      },
                    ],
                  },
                },
              })
            )
          )).status
        ).toBe(400);
        expect([...h.artifacts.values()].join("")).not.toContain("never-store");
      })
  );
});

const sdkPlatform = (names: readonly string[]) => ({
  ...platform,
  modules: [
    { content: "export default {}", name: "main.mjs" },
    {
      content: `var shared=1;export{${names.map((name) => `shared as ${name}`).join(",")}};`,
      name: "scwrap-sdk.mjs",
    },
  ],
});

const installedOf = (
  h: Effect.Success<ReturnType<typeof harness>>,
  versionId: string | null
) =>
  [...h.versions.values()]
    .find((version) => version.id === versionId)
    ?.modules.find((module) => module.name === "installed-releases.mjs")
    ?.content ?? "";

describe("Release isolation", () => {
  it.effect(
    "keeps a Worker release out of the release Worker's modules, reports its isolation only when asked, and refuses a Node release",
    () =>
      Effect.gen(function* isolation() {
        const h = yield* harness();
        const isolated = yield* artifact("isolated", "v2");

        const {
          manifest: { generation, versionId },
        } = yield* h.service.deploy(
          JSON.stringify({
            artifact: isolated,
            deploymentId: "isolation",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        const refused = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              artifact: {
                ...(yield* artifact("node", "v1")),
                nodeCode: "export const node=1",
                nodeDigest: yield* digest("export const node=1"),
              },
              deploymentId: "node",
              expectedGeneration: generation,
            })
          )
        );

        expect(refused.status).toBe(400);

        const installed = installedOf(h, versionId);

        const uploaded = [...h.versions.values()]
          .find((version) => version.id === versionId)
          ?.modules.map(({ name }) => name);

        expect(uploaded).not.toContain(`release-${isolated.digest}.mjs`);
        expect(installed).toContain(
          `"scwrap/isolated":{isolated:true,identity:{"digest":"${isolated.digest}","id":"scwrap/isolated","revision":"v2"},deployedAt:0,deployedBy:null,sharing:"run"}`
        );
        expect(h.artifacts.get(`releases/${isolated.digest}.mjs`)).toBe(
          isolated.code
        );
        expect(
          h.artifacts.get(`sdk/${yield* digest("export const sdk=1")}.mjs`)
        ).toBe("export const sdk=1");
        expect((yield* h.service.catalog()).releases).toEqual([
          {
            digest: isolated.digest,
            id: "scwrap/isolated",
            revision: "v2",
            sharing: "run",
          },
        ]);
        expect(
          (yield* h.service.catalog({ isolation: true })).releases
        ).toEqual([
          {
            digest: isolated.digest,
            id: "scwrap/isolated",
            isolation: "dynamic-worker",
            revision: "v2",
            sharing: "run",
          },
        ]);
      })
  );

  it.effect(
    "writes the active platform's shared SDK module on a Release deploy when its platform was stored without it",
    () =>
      Effect.gen(function* healing() {
        const h = yield* harness();
        const sdkKey = `sdk/${yield* digest("export const sdk=1")}.mjs`;

        h.artifacts.delete(sdkKey);

        yield* h.service.deploy(
          JSON.stringify({
            artifact: yield* artifact("isolated", "v1"),
            deploymentId: "heal-sdk",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        expect(h.artifacts.get(sdkKey)).toBe("export const sdk=1");
      })
  );
});

describe("rollback and platform compatibility", () => {
  it.effect(
    "never rolls a Release back to a recorded Node identity, even after later deploys rewrote its history",
    () =>
      Effect.gen(function* nodeRollback() {
        const h = yield* harness();
        const node = yield* artifact("alpha", "v0");
        const first = yield* artifact("alpha", "v1");
        const second = yield* artifact("alpha", "v2");

        h.records.set(
          "history/releases/alpha",
          JSON.stringify([
            {
              digest: node.digest,
              id: "alpha",
              nodeDigest: node.digest,
              revision: "v0",
            },
          ])
        );

        let { generation } = h.initial.manifest;

        for (const [index, next] of [first, second].entries()) {
          ({
            manifest: { generation },
          } = yield* h.service.deploy(
            JSON.stringify({
              artifact: next,
              deploymentId: `deploy-${index}`,
              expectedGeneration: generation,
            })
          ));
        }

        const named = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              deploymentId: "to-node",
              expectedGeneration: generation,
              revision: "v0",
              rollback: "alpha",
            })
          )
        );

        expect(named.status).toBe(404);
        expect(named.message).toBe(
          "No earlier scwrap/alpha revision v0 that this instance can run is recorded; recorded revisions: v1; skipped Node releases, which an instance no longer runs: v0"
        );

        yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "back",
            expectedGeneration: generation,
            rollback: "alpha",
          })
        );

        expect((yield* h.service.catalog()).releases).toEqual([
          {
            digest: first.digest,
            id: "scwrap/alpha",
            revision: "v1",
            sharing: "run",
          },
        ]);
      })
  );

  it.effect(
    "rolls a Release back to the identity it replaced, then to a named revision, and refuses one never installed",
    () =>
      Effect.gen(function* rollback() {
        const h = yield* harness();
        const first = yield* artifact("alpha", "v1");
        const second = yield* artifact("alpha", "v2");
        const other = yield* artifact("beta", "v1");
        let { generation } = h.initial.manifest;

        for (const [index, next] of [first, other, second].entries()) {
          ({
            manifest: { generation },
          } = yield* h.service.deploy(
            JSON.stringify({
              artifact: next,
              deploymentId: `deploy-${index}`,
              expectedGeneration: generation,
            })
          ));
        }

        const back = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "back",
            expectedGeneration: generation,
            rollback: "alpha",
          })
        );

        expect((yield* h.service.catalog()).releases).toEqual([
          {
            digest: first.digest,
            id: "scwrap/alpha",
            revision: "v1",
            sharing: "run",
          },
          {
            digest: other.digest,
            id: "scwrap/beta",
            revision: "v1",
            sharing: "run",
          },
        ]);
        expect(installedOf(h, back.manifest.versionId)).toContain(
          `"digest":"${first.digest}"`
        );
        expect(installedOf(h, back.manifest.versionId)).not.toContain(
          second.digest
        );

        const forward = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "forward",
            expectedGeneration: back.manifest.generation,
            revision: "v2",
            rollback: "alpha",
          })
        );

        expect((yield* h.service.catalog()).releases[0]).toEqual({
          digest: second.digest,
          id: "scwrap/alpha",
          revision: "v2",
          sharing: "run",
        });

        const unknown = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              deploymentId: "unknown",
              expectedGeneration: forward.manifest.generation,
              revision: "v9",
              rollback: "alpha",
            })
          )
        );

        expect(unknown.status).toBe(404);
        expect(unknown.message).toContain("recorded revisions: v2, v1");

        const fresh = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              deploymentId: "fresh",
              expectedGeneration: forward.manifest.generation,
              rollback: "beta",
            })
          )
        );

        expect(fresh.status).toBe(404);
        expect((yield* h.service.catalog()).generation).toBe(
          forward.manifest.generation
        );
      })
  );

  it.effect(
    "rolls the platform back to the one it replaced and keeps every installed Release",
    () =>
      Effect.gen(function* platformRollback() {
        const h = yield* harness();
        const release = yield* artifact("alpha", "v1");

        const installed = yield* h.service.deploy(
          JSON.stringify({
            artifact: release,
            deploymentId: "alpha",
            expectedGeneration: h.initial.manifest.generation,
          })
        );

        const before = (yield* h.service.catalog()).platformDigest;

        const upgraded = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "upgrade",
            expectedGeneration: installed.manifest.generation,
            platform: sdkPlatform(["Effect"]),
          })
        );

        expect((yield* h.service.catalog()).platformDigest).not.toBe(before);

        yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "platform-back",
            expectedGeneration: upgraded.manifest.generation,
            rollbackPlatform: null,
          })
        );

        expect(yield* h.service.catalog()).toMatchObject({
          pendingDeploymentId: null,
          platformDigest: before,
          releases: [
            {
              digest: release.digest,
              id: "scwrap/alpha",
              revision: "v1",
              sharing: "run",
            },
          ],
        });
      })
  );

  it.effect(
    "keeps the current admin token when it rolls the platform back, under the name the restored platform reads",
    () =>
      Effect.gen(function* platformRollbackAccess() {
        const h = yield* harness();

        const withBindings = (
          names: readonly string[],
          version: string,
          token: string
        ) => ({
          ...sdkPlatform(names),
          metadata: {
            ...platform.metadata,
            bindings: [
              {
                name: "INSTANCE_URL",
                text: `url-${version}`,
                type: "plain_text",
              },
              {
                name: token,
                text: `sha-${version}`,
                type: "plain_text",
              },
            ],
          },
        });

        const old = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "old",
            expectedGeneration: h.initial.manifest.generation,
            platform: withBindings(["Effect"], "old", "RUN_TOKEN_SHA256"),
          })
        );

        const upgraded = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "new",
            expectedGeneration: old.manifest.generation,
            platform: withBindings(
              ["Effect", "Schema"],
              "new",
              "ADMIN_TOKEN_SHA256"
            ),
          })
        );

        yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "platform-back",
            expectedGeneration: upgraded.manifest.generation,
            rollbackPlatform: null,
          })
        );

        const restored = h.remote.platforms.at(-1);

        expect(restored?.bindings).toEqual([
          { name: "INSTANCE_URL", text: "url-old", type: "plain_text" },
          { name: "RUN_TOKEN_SHA256", text: "sha-new", type: "plain_text" },
        ]);
        expect(
          [...h.versions.values()]
            .at(-1)
            ?.modules.find((module) => module.name === "scwrap-sdk.mjs")
            ?.content
        ).toBe(sdkPlatform(["Effect"]).modules[1]?.content);
      })
  );

  it.effect(
    "stops a platform that drops a name an installed Release imports, names the Release, and changes nothing",
    () =>
      Effect.gen(function* incompatiblePlatform() {
        const h = yield* harness();

        const started = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "sdk-v1",
            expectedGeneration: h.initial.manifest.generation,
            platform: sdkPlatform(["Effect", "Schema", "Stream"]),
          })
        );

        const release = yield* artifact("alpha", "v4", ["Schema", "Stream"]);

        const installed = yield* h.service.deploy(
          JSON.stringify({
            artifact: release,
            deploymentId: "alpha",
            expectedGeneration: started.manifest.generation,
          })
        );

        const before = yield* h.service.catalog();
        const { uploads } = h.remote;
        const narrower = sdkPlatform(["Effect", "Schema"]);

        expect(
          yield* h.service.check(narrower.modules[1]?.content ?? "")
        ).toEqual([
          {
            digest: release.digest,
            id: "scwrap/alpha",
            missing: ["Stream"],
            revision: "v4",
          },
        ]);

        const refused = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              deploymentId: "sdk-v2",
              expectedGeneration: installed.manifest.generation,
              platform: narrower,
            })
          )
        );

        expect(refused.status).toBe(409);
        expect(refused.message).toContain(
          `alpha v4 (${release.digest.slice(0, 12)}) imports Stream`
        );
        expect(h.remote.uploads).toBe(uploads);
        expect(yield* h.service.catalog()).toEqual(before);

        const unlinked = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              artifact: yield* artifact("beta", "v1", ["Missing"]),
              deploymentId: "beta",
              expectedGeneration: installed.manifest.generation,
            })
          )
        );

        expect(unlinked.status).toBe(409);
        expect(unlinked.message).toContain("beta v1");
        expect(
          yield* h.service.check(
            sdkPlatform(["Effect", "Schema", "Stream", "Extra"]).modules[1]
              ?.content ?? ""
          )
        ).toEqual([]);
      })
  );
});

describe("users and sharing", () => {
  it.effect(
    "an admin adds a user whose link shows the token once, and only admins add users",
    () =>
      Effect.gen(function* tokenLink() {
        const h = yield* harness();
        const admin = { admin: true, name: "admin/default", user: "admin" };
        const anna = { admin: false, name: "anna/default", user: "anna" };

        const issued = yield* h.service.issueToken(admin, "anna", "default", {
          create: true,
        });

        expect(issued.name).toBe("anna/default");

        const page = (method: "GET" | "POST") =>
          serveControllerObject(
            h.service,
            new Request(`https://scwrap.test/t/${issued.requestId}`, {
              method,
            }),
            Effect.die("only the link page answers")
          ).pipe(
            Effect.flatMap((response) =>
              Effect.promise(response.text.bind(response)).pipe(
                Effect.map((text) => ({ status: response.status, text }))
              )
            )
          );

        const opened = yield* page("GET");

        expect(opened.status).toBe(200);
        expect(opened.text).not.toContain("scw_");

        const revealed = yield* page("POST");

        const token = /value="(?<token>scw_[\w-]+)"/u.exec(revealed.text)
          ?.groups?.token;

        expect(revealed.status).toBe(200);
        expect(token).toBeDefined();
        expect((yield* page("POST")).status).toBe(410);
        expect((yield* h.service.users).anna).toEqual({
          admin: false,
          tokens: { default: yield* digest(token ?? "") },
        });

        const refused = yield* Effect.exit(
          h.service.issueToken(anna, "bob", "default", { create: true })
        );

        expect(Exit.isFailure(refused)).toBe(true);

        yield* h.service.revokeToken(anna, "anna", "default");

        expect((yield* h.service.users).anna?.tokens).toEqual({});
      })
  );

  it.effect(
    "binds the applied users table to every later version, through deploys, platform upgrades, rollbacks and secret rotations, until another table replaces it",
    () =>
      Effect.gen(function* usersTable() {
        const h = yield* harness();
        const sha256 = "a".repeat(64);

        const table = (label: string) => ({
          anna: { tokens: { [label]: sha256 } },
        });

        const accessOf = () =>
          Schema.decodeUnknownSync(
            Schema.Array(
              Schema.Struct({ name: Schema.String, text: Schema.String })
            )
          )(h.remote.platforms.at(-1)?.bindings ?? [])
            .filter(({ name }) => name === "ACCESS")
            .map(({ text }) =>
              Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text)
            );

        expect(accessOf()).toEqual([]);

        const applied = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "users-1",
            expectedGeneration: h.initial.manifest.generation,
            users: table("laptop"),
          })
        );

        expect(applied.phase).toBe("active");
        expect(applied.manifest.generation).not.toBe(
          h.initial.manifest.generation
        );
        expect(accessOf()).toEqual([table("laptop")]);
        expect(yield* h.service.users).toEqual(table("laptop"));

        const deployed = yield* h.service.deploy(
          JSON.stringify({
            artifact: yield* artifact("quotes", "r1"),
            deploymentId: "release",
            expectedGeneration: applied.manifest.generation,
          }),
          { admin: false, name: "anna/laptop", user: "anna" }
        );

        expect(accessOf()).toEqual([table("laptop")]);

        const upgraded = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "upgrade",
            expectedGeneration: deployed.manifest.generation,
            platform: {
              ...platform,
              metadata: {
                ...platform.metadata,
                bindings: [
                  { name: "ACCESS", text: "{}", type: "plain_text" },
                  { name: "GRANTS", text: "{}", type: "plain_text" },
                ],
              },
            },
          })
        );

        expect(accessOf()).toEqual([table("laptop")]);

        const back = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "back",
            expectedGeneration: upgraded.manifest.generation,
            rollbackPlatform: null,
          })
        );

        expect(accessOf()).toEqual([table("laptop")]);

        const replaced = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "users-2",
            expectedGeneration: back.manifest.generation,
            users: table("ci"),
          })
        );

        expect(accessOf()).toEqual([table("ci")]);
        expect(replaced.manifest.releases.map(({ id }) => id)).toEqual([
          "anna/quotes",
        ]);

        const { uploads } = h.remote;

        yield* h.service.rotate("SCRAPER_SETTINGS", "{}");

        expect(h.remote.uploads).toBe(uploads + 1);
        expect(yield* h.service.users).toEqual(table("ci"));
      })
  );

  it.effect(
    "keeps a user's Scraper private until they share it, lets others deploy it only once shared for editing, and keeps scwrap/ Scrapers to admins",
    () =>
      Effect.gen(function* sharing() {
        const h = yield* harness();
        const anna = { admin: false, name: "anna/ci", user: "anna" };
        const bob = { admin: false, name: "bob/ci", user: "bob" };
        const admin = { admin: true, name: "admin/default", user: "admin" };

        const tokens = yield* Effect.forEach([anna, bob, admin], (caller) =>
          digest(`${caller.user}-secret`).pipe(
            Effect.map((sha256) => ({ ...caller, sha256 }))
          )
        );

        const command = Effect.fnUntraced(function* command(
          body: Readonly<Record<string, Schema.Json>>,
          caller: typeof anna | null,
          deploymentId: string
        ) {
          return yield* h.service.deploy(
            JSON.stringify({
              ...body,
              deploymentId,
              expectedGeneration: (yield* h.service.catalog()).generation,
            }),
            caller
          );
        });

        const refusal = (
          body: Readonly<Record<string, Schema.Json>>,
          caller: typeof anna | null,
          deploymentId: string
        ) =>
          Effect.flip(command(body, caller, deploymentId)).pipe(
            Effect.map(({ message, status }) => ({ message, status }))
          );

        const listedBy = (user: string) =>
          serveDeploymentRequest(
            h.service,
            new Request("https://instance.example/deployments", {
              headers: { authorization: `Bearer ${user}-secret` },
            }),
            tokens
          ).pipe(
            Effect.flatMap((response) =>
              Effect.tryPromise(response.json.bind(response))
            ),
            Effect.map((body) =>
              Schema.decodeUnknownSync(
                Schema.Struct({
                  releases: Schema.Array(
                    Schema.Struct({ id: Schema.String, sharing: Schema.String })
                  ),
                })
              )(body).releases.map(
                (release) => `${release.id} ${release.sharing}`
              )
            )
          );

        const quotes = yield* artifact("quotes", "v1");

        yield* command({ artifact: quotes }, anna, "anna-v1");

        expect(yield* listedBy("anna")).toEqual(["anna/quotes private"]);
        expect(yield* listedBy("admin")).toEqual(["anna/quotes private"]);
        expect(yield* listedBy("bob")).toEqual([]);

        const v2 = yield* artifact("quotes", "v2");

        expect(
          (yield* refusal({ artifact: v2, owner: "anna" }, bob, "bob-private"))
            .status
        ).toBe(403);
        expect(
          (yield* refusal(
            { share: "anna/quotes", sharing: "run" },
            bob,
            "bob-share"
          )).status
        ).toBe(403);

        const needsEu = JSON.stringify([
          { name: "eu", provider: "browser-use" },
        ]);

        h.artifacts.set(`requirements/${quotes.digest}.json`, needsEu);

        const unshared = yield* refusal(
          { share: "anna/quotes", sharing: "run" },
          anna,
          "share-unshared"
        );

        expect(unshared.status).toBe(409);
        expect(unshared.message).toContain("no_shared_connection");
        expect(unshared.message).toContain('browser-use "eu"');
        expect(yield* listedBy("bob")).toEqual([]);

        h.artifacts.delete(`requirements/${quotes.digest}.json`);

        yield* command(
          { share: "anna/quotes", sharing: "run" },
          anna,
          "share-run"
        );

        expect(yield* listedBy("bob")).toEqual(["anna/quotes run"]);
        expect(
          (yield* refusal({ artifact: v2, owner: "anna" }, bob, "bob-run"))
            .status
        ).toBe(403);

        const builtWithEu = yield* artifact("quotes", "v3");

        h.artifacts.set(`requirements/${builtWithEu.digest}.json`, needsEu);

        const builtUnshared = yield* refusal(
          { artifact: builtWithEu },
          anna,
          "build-b3_anna"
        );

        expect(builtUnshared.status).toBe(409);
        expect(builtUnshared.message).toContain("no_shared_connection");
        expect(builtUnshared.message).toContain('browser-use "eu"');
        expect(
          (yield* h.service.catalog()).releases.map(({ revision }) => revision)
        ).toEqual(["v1"]);

        const builtPlain = yield* artifact("quotes", "v4");

        h.artifacts.set(`requirements/${builtPlain.digest}.json`, "[]");
        h.artifacts.set(
          "builds/b4/source.json",
          JSON.stringify({
            files: { "quotes.ts": '// browserUse({ connection: "eu" });' },
          })
        );
        yield* command({ artifact: builtPlain }, anna, "build-b4");

        expect(
          (yield* h.service.catalog()).releases.map(({ revision }) => revision)
        ).toEqual(["v4"]);

        yield* h.service.connect(
          { admin: true, name: "admin" },
          JSON.stringify({
            name: "eu",
            provider: "browser-use",
            secret: { key: "bu-shared" },
            shared: true,
          })
        );
        yield* command({ artifact: builtWithEu }, anna, "build-b3_anna");

        expect((yield* h.service.catalog()).releases).toEqual([
          {
            digest: builtWithEu.digest,
            id: "anna/quotes",
            revision: "v3",
            sharing: "run",
          },
        ]);

        yield* command(
          { share: "anna/quotes", sharing: "edit" },
          anna,
          "share-edit"
        );
        yield* command({ artifact: v2, owner: "anna" }, bob, "bob-edit");

        expect((yield* h.service.catalog()).releases).toEqual([
          {
            digest: v2.digest,
            id: "anna/quotes",
            revision: "v2",
            sharing: "edit",
          },
        ]);

        const letters = yield* artifact("letters", "v1");

        yield* command({ artifact: letters }, null, "instance");

        expect(yield* listedBy("bob")).toEqual([
          "anna/quotes edit",
          "scwrap/letters run",
        ]);
        expect(
          (yield* refusal(
            { artifact: letters, owner: "scwrap" },
            bob,
            "bob-scwrap"
          )).status
        ).toBe(403);
        expect(
          (yield* refusal(
            { share: "scwrap/letters", sharing: "edit" },
            null,
            "scwrap-edit"
          )).status
        ).toBe(400);

        yield* command({ artifact: letters, owner: "scwrap" }, admin, "admin");

        expect(
          (yield* h.service.catalog()).releases.map(({ id }) => id)
        ).toEqual(["anna/quotes", "scwrap/letters"]);
      })
  );

  it.effect(
    "forks a Scraper the caller may run into a private copy under their prefix that keeps its origin through later deploys",
    () =>
      Effect.gen(function* forking() {
        const h = yield* harness();
        const anna = { admin: false, name: "anna/ci", user: "anna" };
        const bob = { admin: false, name: "bob/ci", user: "bob" };

        const command = Effect.fnUntraced(function* command(
          body: Readonly<Record<string, Schema.Json>>,
          caller: typeof anna | null,
          deploymentId: string
        ) {
          return yield* h.service.deploy(
            JSON.stringify({
              ...body,
              deploymentId,
              expectedGeneration: (yield* h.service.catalog()).generation,
            }),
            caller
          );
        });

        const refusal = (
          body: Readonly<Record<string, Schema.Json>>,
          caller: typeof anna | null,
          deploymentId: string
        ) =>
          Effect.flip(command(body, caller, deploymentId)).pipe(
            Effect.map(({ status }) => status)
          );

        const quotes = yield* artifact("quotes", "v1");
        const letters = yield* artifact("letters", "v1");

        yield* command({ artifact: quotes }, anna, "anna-v1");
        yield* command({ artifact: letters }, null, "instance");

        const kept = {
          buildId: "b1",
          deployedBy: "anna/ci",
          digest: quotes.digest,
          entry: "quotes.ts",
          files: { "quotes.ts": "export default 1;" },
          id: "anna/quotes",
          revision: "v1",
          storedAt: 1,
        };

        h.artifacts.set(
          `sources/anna/quotes/${quotes.digest}.json`,
          JSON.stringify(kept)
        );

        expect(yield* refusal({ fork: "anna/quotes" }, bob, "private")).toBe(
          404
        );

        yield* command({ share: "anna/quotes", sharing: "run" }, anna, "share");

        expect(yield* refusal({ fork: "anna/quotes" }, anna, "own")).toBe(409);
        expect(yield* refusal({ fork: "scwrap/letters" }, bob, "unkept")).toBe(
          409
        );

        yield* command({ fork: "anna/quotes" }, bob, "fork");

        const origin = {
          digest: quotes.digest,
          id: "anna/quotes",
          revision: "v1",
        };

        const forkOf = Effect.gen(function* forkOf() {
          return (yield* h.service.catalog({ deployed: true })).releases.find(
            ({ id }) => id === "bob/quotes"
          );
        });

        expect(yield* forkOf).toMatchObject({
          digest: quotes.digest,
          forkedFrom: origin,
          revision: "v1",
          sharing: "private",
        });
        expect(
          JSON.parse(
            String(h.artifacts.get(`sources/bob/quotes/${quotes.digest}.json`))
          )
        ).toMatchObject({
          files: kept.files,
          forkedFrom: origin,
          id: "bob/quotes",
        });
        yield* command({ fork: "anna/quotes" }, bob, "fork-retried");

        expect(yield* forkOf).toMatchObject({
          forkedFrom: origin,
          revision: "v1",
        });

        yield* command(
          { artifact: yield* artifact("quotes", "v2") },
          bob,
          "bob-v2"
        );

        expect(yield* forkOf).toMatchObject({
          forkedFrom: origin,
          revision: "v2",
          sharing: "private",
        });
        expect(
          (yield* h.service.catalog()).releases.find(
            ({ id }) => id === "anna/quotes"
          )?.revision
        ).toBe("v1");

        yield* command({ fork: "anna/quotes" }, bob, "fork-after-change");

        expect(yield* forkOf).toMatchObject({ revision: "v2" });

        yield* command(
          { artifact: yield* artifact("quotes", "v3") },
          anna,
          "anna-v3"
        );

        expect(yield* refusal({ fork: "anna/quotes" }, bob, "newer")).toBe(409);
      })
  );
});

const withClass = (main: string) => ({
  ...platform,
  metadata: {
    ...platform.metadata,
    migrations: [{ new_sqlite_classes: ["Extra"], tag: "v2" }],
  },
  modules: [
    { content: main, name: "main.mjs" },
    platform.modules[1] ?? { content: "", name: "scwrap-sdk.mjs" },
  ],
});

describe("Durable Object classes", () => {
  it.effect(
    "adds a declared class once through a non-versioned deploy, then uploads versions again and refuses a rollback across it",
    () =>
      Effect.gen(function* durableObjectClass() {
        const h = yield* harness();
        const initialDigest = (yield* h.service.catalog()).platformDigest;

        const added = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "add-class",
            expectedGeneration: h.initial.manifest.generation,
            platform: withClass("export class Extra {}"),
          })
        );

        expect(h.remote.migrations).toEqual([
          {
            new_tag: "v2",
            old_tag: "v1",
            steps: [{ new_sqlite_classes: ["Extra"] }],
          },
        ]);
        expect(h.remote.current).toBe(added.manifest.versionId);
        expect(added.phase).toBe("active");

        const release = yield* h.service.deploy(
          JSON.stringify({
            artifact: yield* artifact("alpha", "v1"),
            deploymentId: "alpha",
            expectedGeneration: added.manifest.generation,
          })
        );

        const upgraded = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "same-classes",
            expectedGeneration: release.manifest.generation,
            platform: withClass("export class Extra {} export const v=2;"),
          })
        );

        expect(h.remote.migrations).toHaveLength(1);
        expect(h.remote.current).toBe(upgraded.manifest.versionId);

        const back = yield* h.service.deploy(
          JSON.stringify({
            deploymentId: "back-to-added",
            expectedGeneration: upgraded.manifest.generation,
            rollbackPlatform: null,
          })
        );

        expect(h.remote.migrations).toHaveLength(1);

        const across = yield* Effect.flip(
          h.service.deploy(
            JSON.stringify({
              deploymentId: "across",
              expectedGeneration: back.manifest.generation,
              rollbackPlatform: initialDigest,
            })
          )
        );

        expect(across.status).toBe(409);
        expect(across.message).toContain("migration v2");
        expect((yield* h.service.catalog()).generation).toBe(
          back.manifest.generation
        );
      })
  );
});

const asText = Schema.decodeUnknownSync(Schema.String);

const storedSecret = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ secret: Schema.Struct({ key: Schema.String }) })
  )
);

const legacyConnection = (provider: string, name: string) => ({
  binding: `CONNECTION_${provider}_${name}`.toUpperCase(),
  name,
  owner: "default",
  provider,
  shared: true,
});

describe("connection key state", () => {
  it.effect(
    "asks the release Worker whether a connection stored before keySet was recorded holds a key, and answers null when it cannot tell",
    () =>
      Effect.gen(function* legacyKeyState() {
        const h = yield* harness();

        h.records.set(
          "connections",
          JSON.stringify([
            legacyConnection("browser-run", "default"),
            {
              ...legacyConnection("browser-use", "default"),
              keySet: true,
              keySetAt: 5,
            },
            legacyConnection("firecrawl", "default"),
          ])
        );

        const asked: string[][] = [];

        const listed = (
          heldKeys?: (bindings: readonly string[]) => boolean[]
        ) =>
          deploymentService(h.state, h.store, h.cloud, {
            active: Effect.succeed([]),
            heldKeys:
              heldKeys === undefined
                ? () =>
                    Effect.fail(
                      new DeploymentError({
                        message: "Connection keys unknown",
                        status: 503,
                      })
                    )
                : (bindings) =>
                    Effect.sync(() => {
                      asked.push([...bindings]);

                      return heldKeys(bindings);
                    }),
            stop: () => Effect.void,
          }).pipe(
            Effect.flatMap((service) => service.connections),
            Effect.map((entries) =>
              entries.map(({ keySet, keySetAt, provider }) => ({
                keySet,
                keySetAt,
                provider,
              }))
            )
          );

        expect(
          yield* listed((bindings) =>
            bindings.map((binding) => binding.includes("FIRECRAWL"))
          )
        ).toEqual([
          { keySet: false, keySetAt: null, provider: "browser-run" },
          { keySet: true, keySetAt: 5, provider: "browser-use" },
          { keySet: true, keySetAt: null, provider: "firecrawl" },
        ]);
        expect(asked).toEqual([
          ["CONNECTION_BROWSER-RUN_DEFAULT", "CONNECTION_FIRECRAWL_DEFAULT"],
        ]);
        expect((yield* listed()).map(({ keySet }) => keySet)).toEqual([
          null,
          true,
          null,
        ]);
      })
  );
});

describe("connection links", () => {
  it.effect(
    "stores a key entered in the form at the link, never through the deployer routes, once, for the requesting token, until the link expires",
    () =>
      Effect.gen(function* connectionLinks() {
        const h = yield* harness();

        const deployers = yield* Effect.forEach(
          ["default", "anna", "bob"],
          (name) =>
            digest(`${name}-secret`).pipe(
              Effect.map((sha256) =>
                name === "default"
                  ? {
                      admin: true,
                      name: "admin/default",
                      sha256,
                      user: "admin",
                    }
                  : {
                      admin: false,
                      name: `${name}/default`,
                      sha256,
                      user: name,
                    }
              )
            )
        );

        const api = (
          token: string,
          path: string,
          body?: Readonly<Record<string, Schema.Json>>
        ) =>
          serveDeploymentRequest(
            h.service,
            new Request(
              `https://instance.test${path}`,
              body === undefined
                ? { headers: { authorization: `Bearer ${token}-secret` } }
                : {
                    body: JSON.stringify(body),
                    headers: { authorization: `Bearer ${token}-secret` },
                    method: "POST",
                  }
            ),
            deployers
          ).pipe(
            Effect.flatMap((response) =>
              Effect.promise(response.json.bind(response)).pipe(
                Effect.map((json) => ({
                  body: Schema.decodeUnknownSync(
                    Schema.Record(Schema.String, Schema.Json)
                  )(json),
                  status: response.status,
                }))
              )
            )
          );

        const probed: string[] = [];
        let verdict = 200;

        const form = (url: string, key?: string) =>
          serveControllerObject(
            h.service,
            new Request(
              url,
              key === undefined
                ? {}
                : { body: new URLSearchParams({ key }), method: "POST" }
            ),
            Effect.die("only the link page answers"),
            (check) =>
              Effect.sync(() => {
                probed.push(check.headers["X-Browser-Use-API-Key"] ?? "");

                return verdict;
              })
          ).pipe(
            Effect.flatMap((response) =>
              Effect.promise(response.text.bind(response)).pipe(
                Effect.map((text) => ({ status: response.status, text }))
              )
            )
          );

        const binding = yield* connectionBinding(
          "browser-use",
          "anna",
          "probe"
        );

        expect(
          (yield* api("anna", "/connections/requests", {
            provider: "browser-use",
            settings: { key: "bu-in-chat" },
          })).status
        ).toBe(400);
        expect(
          (yield* api("anna", "/connections/requests", {
            provider: "workers-ai",
          })).status
        ).toBe(400);
        expect(
          (yield* api("anna", "/connections/requests", {
            provider: "browser-use",
            shared: true,
          })).status
        ).toBe(403);

        const requested = yield* api("anna", "/connections/requests", {
          name: "probe",
          provider: "browser-use",
        });

        expect(requested.status).toBe(200);
        expect(requested.body).toMatchObject({
          connection: null,
          expiresAt: 30 * 60_000,
          name: "probe",
          owner: "anna",
          status: "pending",
        });

        const requestId = asText(requested.body.requestId);
        const url = asText(requested.body.url);

        const storedKey = () =>
          storedSecret(h.remote.secrets.get(binding)).secret.key;

        expect(url).toBe(`https://instance.test/connect/${requestId}`);
        expect(
          (yield* api("bob", `/connections/requests/${requestId}`)).status
        ).toBe(404);
        expect(
          (yield* api("default", `/connections/requests/${requestId}`)).body
            .status
        ).toBe("pending");

        const page = yield* form(url);

        expect(page.status).toBe(200);
        expect(page.text).toContain("Connect browser-use");
        expect(page.text).toContain('type="password"');

        verdict = 401;
        const refused = yield* form(url, "bu-wrong");

        expect(refused.status).toBe(400);
        expect(refused.text).toContain("refused this key");
        expect(h.remote.secrets.has(binding)).toBe(false);

        verdict = 200;
        const stored = yield* form(url, " bu-right\n");

        expect(stored.status).toBe(200);
        expect(stored.text).toContain("connection probe is stored");
        expect(probed).toEqual(["bu-wrong", "bu-right"]);
        expect(
          JSON.parse(h.remote.secrets.get(binding) ?? "null")
        ).toMatchObject({
          name: "probe",
          owner: "anna",
          secret: { key: "bu-right" },
          shared: false,
        });

        const done = yield* api("anna", `/connections/requests/${requestId}`);

        expect(done.body).toMatchObject({
          connection: {
            name: "probe",
            owner: "anna",
            provider: "browser-use",
            shared: false,
          },
          status: "connected",
          url: null,
        });
        expect(JSON.stringify(done.body)).not.toContain("bu-right");
        expect(done.body.connection).toMatchObject({
          keySet: true,
          keySetAt: 0,
        });

        const listed = yield* api("anna", "/connections");

        expect(listed.body.connections).toEqual([
          {
            keySet: true,
            keySetAt: 0,
            name: "probe",
            owner: "anna",
            provider: "browser-use",
            shared: false,
          },
        ]);
        expect(JSON.stringify(listed.body)).not.toContain("bu-right");

        yield* form(url, "bu-replayed");

        expect(storedKey()).toBe("bu-right");

        const late = yield* api("anna", "/connections/requests", {
          name: "late",
          provider: "browser-use",
        });

        yield* TestClock.adjust("31 minutes");

        expect((yield* form(asText(late.body.url), "bu-late")).status).toBe(
          410
        );
        expect(
          (yield* api(
            "anna",
            `/connections/requests/${asText(late.body.requestId)}`
          )).body.status
        ).toBe("expired");
        expect(
          (yield* form(`https://instance.test/connect/${"x".repeat(43)}`))
            .status
        ).toBe(404);

        const keyless = yield* api("bob", "/connections/requests", {
          provider: "browser-run",
        });

        expect(keyless.body).toMatchObject({
          connection: {
            keySet: false,
            keySetAt: null,
            name: "default",
            owner: "bob",
          },
          status: "connected",
          url: null,
        });
      })
  );
});

const edgeAnswering = (answers: readonly (string | null | undefined)[]) => {
  const probes = { count: 0 };

  return {
    probes,
    serving: Effect.sync(() => {
      probes.count += 1;

      return answers[Math.min(probes.count, answers.length) - 1];
    }),
  };
};

describe("served deploys", () => {
  const generation = "c".repeat(64);
  const old = "d".repeat(64);

  const deployed = () =>
    Response.json({ deploymentId: "next", generation, status: "active" });

  const current = Effect.succeed(generation);

  const settledWithin = Effect.fn("settledWithin")(function* settledWithin<
    A,
    E,
  >(effect: Effect.Effect<A, E>) {
    const fiber = yield* Effect.forkChild(effect);

    yield* TestClock.withLive(Effect.sleep("1 millis")).pipe(
      Effect.andThen(TestClock.adjust("1 second")),
      Effect.repeat({ times: 40 })
    );

    return yield* Fiber.join(fiber);
  });

  it.effect(
    "answers active once the release Worker serves the new generation five times in a row",
    () =>
      Effect.gen(function* flapping() {
        const { probes, serving } = edgeAnswering([
          old,
          generation,
          null,
          generation,
          old,
          generation,
        ]);

        const response = yield* settledWithin(
          answerWhenServed(deployed(), serving, current)
        );

        expect(response.status).toBe(200);
        expect(
          yield* Effect.promise(
            // oxlint-disable-next-line typescript/promise-function-async -- json reads the response body, a Promise boundary.
            () => response.json()
          )
        ).toMatchObject({
          status: "active",
        });
        expect(probes.count).toBe(10);
      })
  );

  it.effect(
    "answers 503 not_served_yet when the old generation keeps answering",
    () =>
      Effect.gen(function* stale() {
        const response = yield* settledWithin(
          answerWhenServed(deployed(), edgeAnswering([old]).serving, current)
        );

        expect(response.status).toBe(503);
        expect(
          yield* Effect.promise(
            // oxlint-disable-next-line typescript/promise-function-async -- json reads the response body, a Promise boundary.
            () => response.json()
          )
        ).toMatchObject({
          code: "not_served_yet",
        });
      })
  );

  it.effect(
    "passes a replaced deployment, a pending one and a release Worker that cannot tell straight through",
    () =>
      Effect.gen(function* untouched() {
        const replaced = edgeAnswering([old]);

        expect(
          (yield* answerWhenServed(
            deployed(),
            replaced.serving,
            Effect.succeed(old)
          )).status
        ).toBe(200);
        expect(replaced.probes.count).toBe(0);

        const pending = edgeAnswering([old]);

        expect(
          (yield* answerWhenServed(
            Response.json({
              deploymentId: "next",
              generation,
              status: "pending",
            }),
            pending.serving,
            current
          )).status
        ).toBe(200);
        expect(pending.probes.count).toBe(0);

        const legacy = edgeAnswering([undefined]);

        expect(
          (yield* answerWhenServed(deployed(), legacy.serving, current)).status
        ).toBe(200);
        expect(legacy.probes.count).toBe(1);
      })
  );
});
