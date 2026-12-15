import { describe, expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import { Effect } from "effect";
import type { Schema } from "effect";

import { serveDeploymentRequest } from "../src/deployment-http.js";
import { deploymentService } from "../src/deployment-service.js";
import { artifact, harness } from "./deployment-harness.js";

const source = { commit: "a".repeat(40), repository: "team/sport" };

const setup = Effect.fnUntraced(function* setup() {
  const h = yield* harness();
  const club = yield* artifact("club", "v1");

  const original = {
    package: {
      bundles: [
        { artifact: club, path: "football/plan/club" },
        { artifact: club, path: "tennis/club" },
      ],
      collections: ["football", "tennis"],
      version: 1,
    },
    source,
  };

  const update = {
    package: {
      bundles: [
        {
          artifact: yield* artifact("club", "v2"),
          path: "football/league/club",
        },
      ],
      collections: ["football"],
      version: 1,
    },
    source: { ...source, commit: "b".repeat(40) },
  };

  const deploy = Effect.fnUntraced(function* deploy(
    deploymentId: string,
    fields: Readonly<Record<string, Schema.Json>>
  ) {
    return yield* h.service.deploy(
      JSON.stringify({
        deploymentId,
        expectedGeneration: (yield* h.service.catalog()).generation,
        ...fields,
      })
    );
  });

  return { ...h, club, deploy, original, update };
});

describe("bundle installations", () => {
  it.effect(
    "keeps separate source histories for identical code and restores absence on rollback",
    () =>
      Effect.gen(function* sourceHistory() {
        const h = yield* setup();
        const installation = "sport";
        const fields = { installation, ...h.update };

        const companion = Effect.fnUntraced(function* companion(
          comment: string,
          file = "club.ts"
        ) {
          const map = JSON.stringify({
            mappings: "AACA",
            names: [],
            sources: [file],
            sourcesContent: [
              `// ${comment}\nexport const revision: string = 'v2';`,
            ],
            version: 3,
          });

          return {
            releases: [
              {
                artifactDigest: (yield* artifact("club", "v2")).digest,
                map,
                mapDigest: yield* digest(map),
                path: "football/league/club",
              },
            ],
            version: 1,
          };
        });

        const first = yield* companion("first private comment");
        const second = yield* companion("second private comment");
        const firstDigest = yield* digest(JSON.stringify(first));
        const secondDigest = yield* digest(JSON.stringify(second));
        yield* h.deploy("bare", fields);
        yield* h.deploy("one", { ...fields, sourceMaps: first });
        const one = yield* h.service.installation(installation);
        expect(one?.sourceMapsDigest).toBe(firstDigest);
        yield* h.deploy("two", { ...fields, sourceMaps: second });
        expect(
          (yield* h.service.installation(installation))?.sourceMapsDigest
        ).toBe(secondDigest);
        expect(h.artifacts.get(`source-maps/${firstDigest}.json`)).toBe(
          JSON.stringify(first)
        );
        expect(h.artifacts.get(`source-maps/${secondDigest}.json`)).toBe(
          JSON.stringify(second)
        );
        expect(JSON.stringify([...h.records.values()])).not.toContain(
          "private comment"
        );
        expect(JSON.stringify([...h.versions.values()])).not.toContain(
          "private comment"
        );

        const run = {
          digest: (yield* artifact("club", "v2")).digest,
          revision: "v2",
          scraper: "football/league/club",
        };

        const restarted = yield* deploymentService(h.state, h.store, h.cloud);
        expect(
          yield* restarted.sourceMapForRun({ ...run, deploymentId: "one" })
        ).toContain("first private comment");
        expect(
          yield* restarted.sourceMapForRun({ ...run, deploymentId: "two" })
        ).toContain("second private comment");
        expect(yield* restarted.sourceMapForRun(run)).toBeNull();
        expect(
          yield* restarted.sourceMapForRun({ ...run, deploymentId: "bare" })
        ).toBeNull();
        expect(
          yield* restarted.sourceMapForRun({
            ...run,
            deploymentId: "two",
            digest: h.club.digest,
          })
        ).toBeNull();
        expect(yield* restarted.catalog({ sourceMaps: true })).toMatchObject({
          sourceMapsDigests: { sport: secondDigest },
        });
        expect(yield* restarted.catalog()).not.toHaveProperty(
          "sourceMapsDigests"
        );

        const rollback = { installation, rollbackInstallation: true };
        yield* h.deploy("restore", rollback);
        expect(
          yield* restarted.sourceMapForRun({ ...run, deploymentId: "restore" })
        ).toContain("first private comment");
        expect(
          yield* restarted.sourceMapForRun({ ...run, deploymentId: "two" })
        ).toContain("second private comment");
        expect(yield* h.service.installation(installation)).toEqual(one);
        yield* h.deploy("plain", fields);
        expect(yield* h.service.installation(installation)).toEqual(h.update);
        yield* h.deploy("three", { ...fields, sourceMaps: second });
        yield* h.deploy("restore-bare", rollback);
        expect(yield* h.service.installation(installation)).toEqual(h.update);

        for (const sourceMaps of [
          yield* companion("outside", "../private.ts"),
          ...[
            { path: "football/club" },
            { mapDigest: h.club.digest },
            { artifactDigest: h.club.digest },
            { map: "{}", mapDigest: yield* digest("{}") },
          ].map((change) => ({
            releases: first.releases.map((release) => ({
              ...release,
              ...change,
            })),
            version: 1,
          })),
        ]) {
          expect(
            (yield* Effect.flip(h.deploy("invalid", { ...fields, sourceMaps })))
              .status
          ).toBe(400);
        }

        expect(yield* h.service.installation(installation)).toEqual(h.update);
      })
  );

  it.effect(
    "reconciles one activation and restores the entire previous package after restart",
    () =>
      Effect.gen(function* restore() {
        const h = yield* setup();
        const installation = "sport";
        expect(yield* h.service.installation(installation)).toBeNull();
        yield* h.deploy("original", { installation, ...h.original });

        const local = {
          bundles: [{ artifact: h.club, path: "other/club" }],
          collections: ["other"],
          version: 1,
        };

        yield* h.deploy("local", { installation: "local", package: local });
        yield* h.deploy("legacy", { artifact: h.club });
        const before = yield* h.service.catalog();
        expect(before.releases.map(({ id }) => id)).toEqual([
          "club",
          "football/plan/club",
          "other/club",
          "tennis/club",
        ]);
        h.remote.loseUpload = true;
        expect(
          (yield* Effect.flip(
            h.deploy("update", { installation, ...h.update })
          )).status
        ).toBe(503);
        expect(yield* h.service.installation(installation)).toEqual(h.original);
        const service = yield* deploymentService(h.state, h.store, h.cloud);
        const { uploads } = h.remote;
        yield* service.status("update");
        expect(h.remote.uploads).toBe(uploads);
        expect(yield* service.installation(installation)).toEqual(h.update);
        const after = yield* service.catalog();
        expect(after.releases.map(({ id }) => id)).toEqual([
          "club",
          "football/league/club",
          "other/club",
        ]);
        expect((yield* service.history).releases).toEqual({});
        const rollback = { installation, rollbackInstallation: true };
        expect(
          (yield* Effect.flip(
            h.deploy("stale", {
              ...rollback,
              expectedGeneration: before.generation,
            })
          )).status
        ).toBe(409);
        yield* h.deploy("again", { installation, ...h.update });
        yield* h.deploy("restore", rollback);
        expect((yield* service.catalog()).releases).toEqual(before.releases);
        expect(yield* service.installation(installation)).toEqual(h.original);
        expect(yield* service.installation("local")).toStrictEqual({
          package: local,
        });
        expect(h.remote.activations.every((mode) => mode === "deferred")).toBe(
          true
        );
      })
  );

  it.effect(
    "changes generation for source-only updates and reserves even empty collections",
    () =>
      Effect.gen(function* emptyCollection() {
        const h = yield* setup();

        const empty = {
          installation: "sport",
          package: { bundles: [], collections: ["tennis"], version: 1 },
        };

        yield* h.deploy("first", { ...empty, source });
        const first = yield* h.service.catalog();
        yield* h.deploy("second", { ...empty, source: h.update.source });
        const second = yield* h.service.catalog();
        expect(second.releases).toEqual([]);
        expect(second.generation).not.toBe(first.generation);
        expect(
          (yield* Effect.flip(
            h.deploy("other", { installation: "other", ...h.original })
          )).status
        ).toBe(409);
      })
  );

  it.effect(
    "reserves collection roots, binds the source and rechecks ownership on rollback",
    () =>
      Effect.gen(function* conflicts() {
        const h = yield* setup();
        const installation = "sport";
        yield* h.deploy("original", { installation, ...h.original });
        const before = yield* h.service.catalog();
        const root = yield* artifact("tennis", "v1");

        for (const fields of [
          { installation, package: h.update.package },
          {
            installation,
            ...h.update,
            source: { ...source, repository: "other/sport" },
          },
          { installation: "other", ...h.update },
          { artifact: root },
          { artifacts: [{ artifact: h.club }, { artifact: root }] },
          { remove: "tennis/club" },
          { rollback: "tennis/club" },
        ]) {
          expect(
            (yield* Effect.flip(h.deploy("conflict", fields))).status
          ).toBe(409);
        }

        expect(yield* h.service.catalog()).toEqual(before);
        yield* h.deploy("update", { installation, ...h.update });

        const local = {
          installation: "local",
          package: {
            bundles: [{ artifact: h.club, path: "tennis/club" }],
            collections: ["tennis"],
            version: 1,
          },
        };

        yield* h.deploy("local", local);
        expect(
          (yield* Effect.flip(h.deploy("git", { ...local, source }))).status
        ).toBe(409);
        expect(
          (yield* Effect.flip(
            h.deploy("restore", { installation, rollbackInstallation: true })
          )).status
        ).toBe(409);
        expect(yield* h.service.installation(installation)).toEqual(h.update);
      })
  );

  it.effect(
    "rejects mixed legacy requests, non-admin installs and a bad second artifact before upload",
    () =>
      Effect.gen(function* reject() {
        const h = yield* setup();

        const command = {
          deploymentId: "install",
          expectedGeneration: h.initial.manifest.generation,
          installation: "sport",
          ...h.original,
        };

        const caller = { admin: false, name: "default", user: "user" };
        expect(
          (yield* Effect.flip(
            h.service.deploy(JSON.stringify(command), caller)
          )).status
        ).toBe(403);
        const body = JSON.stringify({ ...command, remove: "club" });

        const response = yield* serveDeploymentRequest(
          h.service,
          new Request("https://instance.example/deployments", {
            body,
            headers: { authorization: "Bearer owner-token" },
            method: "POST",
          }),
          [{ ...caller, admin: true, sha256: yield* digest("owner-token") }]
        );

        expect(response.status).toBe(400);

        const bad = {
          ...command.package,
          bundles: [
            { artifact: h.club, path: "football/club" },
            { artifact: { ...h.club, code: "changed" }, path: "tennis/club" },
          ],
        };

        expect(
          (yield* Effect.flip(h.deploy("bad", { ...command, package: bad })))
            .status
        ).toBe(400);
        expect(h.remote.uploads).toBe(1);
        expect(yield* h.service.installation("sport")).toBeNull();
      })
  );
});
