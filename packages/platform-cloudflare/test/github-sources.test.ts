import { expect, it } from "@effect/vitest";
import { digest } from "@scwrap/deploy/protocol";
import { Effect, Exit, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import {
  serveControllerObject,
  serveDeploymentRequest,
} from "../src/deployment-http.js";
import { githubSources } from "../src/github-sources.js";
import { artifact, harness } from "./deployment-harness.js";

const repository = "team/sport";

const source = { name: "sport", repository };

const privateSource = { ...source, connection: "github:sport" };

const commit = "a".repeat(40);

const api = `https://api.github.com/repos/${repository}`;

const publicAsset = `https://github.com/${repository}/releases/download/scwrap-${commit}/bundle.scwrap`;

const text = '{ "bundles": [] }\n';

const release = (sha: string, id: number) => ({
  assets: [{ id, name: "bundle.scwrap" }],
  draft: false,
  tag_name: `scwrap-${sha}`,
});

const github = (routes: Readonly<Record<string, Response>>) => {
  const calls: Request[] = [];

  // oxlint-disable-next-line typescript/promise-function-async -- The fake Fetch transport returns a Promise at the HTTP boundary.
  const fetch: typeof globalThis.fetch = (url, init) => {
    const request = new Request(url, init);
    calls.push(request);

    return Promise.resolve(
      routes[request.url] ?? new Response(null, { status: 404 })
    );
  };

  return {
    calls,
    provide: Effect.provideService(FetchHttpClient.Fetch, fetch),
  };
};

it.effect(
  "rejects mismatched sources and never follows external asset redirects",
  () =>
    Effect.gen(function* refused() {
      const { state } = yield* harness();
      const sources = githubSources(state);

      expect(
        (yield* Effect.flip(
          sources.add({ ...source, connection: "github:other" })
        )).status
      ).toBe(400);
      expect(
        (yield* Effect.flip(sources.add({ ...source, repository: "team/.." })))
          .status
      ).toBe(400);
      yield* sources.add(source);

      const { calls, provide } = github({
        [publicAsset]: Response.redirect("https://example.org/download"),
      });

      expect(
        (yield* Effect.flip(sources.release("sport", commit).pipe(provide)))
          .status
      ).toBe(502);
      expect(calls.map((call) => call.url)).toEqual([publicAsset]);
    })
);

it.effect("reports exhausted GitHub quota instead of reporting no update", () =>
  Effect.gen(function* limited() {
    const { state } = yield* harness();
    const sources = githubSources(state);
    yield* sources.add(source);
    yield* sources.setUpdateToken("public-read");
    yield* sources.setUpdateToken(null);

    const { calls, provide } = github({
      [`${api}/compare/${commit}...main?per_page=100&page=1`]: new Response(
        null,
        {
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "1735689600",
          },
          status: 403,
        }
      ),
    });

    const failure = yield* Effect.flip(
      sources.check("sport", commit).pipe(provide)
    );

    expect(failure.status).toBe(429);
    expect(failure.message).toContain("2025-01-01T00:00:00.000Z");
    expect(calls[0]?.headers.has("authorization")).toBe(false);
  })
);

it.effect("returns no update when main diverged", () =>
  Effect.gen(function* diverged() {
    const { state } = yield* harness();
    const sources = githubSources(state);
    yield* sources.add(source);

    const { calls, provide } = github({
      [`${api}/compare/${commit}...main?per_page=100&page=1`]: Response.json({
        commits: [{ sha: "f".repeat(40) }],
        status: "diverged",
        total_commits: 1,
      }),
    });

    expect(yield* sources.check("sport", commit).pipe(provide)).toBeNull();
    expect(calls).toHaveLength(1);
  })
);

it.effect(
  "binds each deploy token to its source, including generation reads, and rotates it on re-add",
  () =>
    Effect.gen(function* rotate() {
      const { state, records } = yield* harness();
      const sources = githubSources(state);
      const first = yield* sources.add(source);
      expect(first.link).toBeUndefined();
      expect([...records.values()].join(",")).not.toContain(first.deployToken);
      expect(yield* sources.authorize(first.deployToken, repository)).toBe(
        "sport"
      );
      expect(
        (yield* Effect.flip(
          sources.authorize(first.deployToken, "other/sport", commit)
        )).status
      ).toBe(403);
      expect(
        (yield* Effect.flip(
          sources.authorize(first.deployToken, repository, "main")
        )).status
      ).toBe(400);
      expect(
        (yield* Effect.flip(
          sources.add({ ...source, repository: "team/other" })
        )).status
      ).toBe(409);
      expect((yield* Effect.flip(sources.add(privateSource))).status).toBe(409);
      const second = yield* sources.add(source);
      expect(
        (yield* Effect.flip(sources.authorize(first.deployToken, repository)))
          .status
      ).toBe(403);
      const restarted = githubSources(state);
      expect(yield* restarted.repository("sport")).toBe(repository);
      expect(
        yield* restarted.authorize(second.deployToken, repository, commit)
      ).toBe("sport");
    })
);

it.effect(
  "expires links, replaces pending invitations and consumes exactly one concurrent submission",
  () =>
    Effect.gen(function* oneTime() {
      const { state, records } = yield* harness();
      const sources = githubSources(state);
      const first = yield* sources.add(privateSource);
      expect(first.link).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect([...records.values()].join(",")).not.toContain(first.link);
      expect(
        (yield* Effect.flip(sources.release("sport", commit))).status
      ).toBe(409);
      yield* TestClock.adjust("30 minutes");
      expect(
        (yield* Effect.flip(sources.connect(first.link ?? "", "read"))).status
      ).toBe(410);
      const replaced = yield* sources.add(privateSource);
      const current = yield* sources.add(privateSource);
      expect(
        (yield* Effect.flip(sources.connect(replaced.link ?? "", "read")))
          .status
      ).toBe(410);

      const attempts = yield* Effect.forEach(
        ["one", "two"],
        (token) => Effect.exit(sources.connect(current.link ?? "", token)),
        { concurrency: 2 }
      );

      expect(attempts.filter(Exit.isSuccess)).toHaveLength(1);
    })
);

it.effect(
  "keeps the read token separate and sends it only to GitHub, never to the signed download",
  () =>
    Effect.gen(function* privateDownload() {
      const { state, records } = yield* harness();
      const sources = githubSources(state);
      const { link } = yield* sources.add(privateSource);
      yield* sources.connect(link ?? "", "private-read-token");
      expect((yield* sources.add(privateSource)).link).toBeUndefined();
      expect(
        [...records].filter(([, value]) => value.includes("private-read-token"))
      ).toEqual([["github-secret:sport", "private-read-token"]]);

      const location =
        "https://release-assets.githubusercontent.com/download?signature=example";

      const { calls, provide } = github({
        [`${api}/releases/tags/scwrap-${commit}`]: Response.json(
          release(commit, 17)
        ),
        [`${api}/releases/assets/17`]: new Response(null, {
          headers: { location },
          status: 302,
        }),
        [location]: new Response(text),
      });

      expect(
        yield* githubSources(state).release("sport", commit).pipe(provide)
      ).toBe(text);
      expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
        "Bearer private-read-token",
        "Bearer private-read-token",
        null,
      ]);
      expect(calls.map((call) => call.redirect)).toEqual([
        "manual",
        "manual",
        "manual",
      ]);
      expect(calls[1]?.headers.get("accept")).toBe("application/octet-stream");
    })
);

it.effect(
  "checks public releases in main history order, skipping drafts and merged non-descendants without installing",
  () =>
    Effect.gen(function* check() {
      const { state, records } = yield* harness();
      const sources = githubSources(state);
      yield* sources.add(source);
      const before = new Map(records);
      const older = "b".repeat(40);
      const newer = "c".repeat(40);
      const side = "d".repeat(40);
      const tip = "e".repeat(40);

      const { calls, provide } = github({
        [`${api}/compare/${commit}...main?per_page=100&page=1`]: Response.json({
          commits: [older, newer, side, tip].map((sha) => ({ sha })),
          status: "ahead",
          total_commits: 4,
        }),
        [`${api}/releases?per_page=100&page=1`]: Response.json([
          release(older, 1),
          release(side, 3),
          release(newer, 2),
          { ...release(tip, 4), draft: true },
        ]),
        [`${api}/compare/${commit}...${side}?per_page=1`]: Response.json({
          status: "diverged",
        }),
        [`${api}/compare/${commit}...${newer}?per_page=1`]: Response.json({
          status: "ahead",
        }),
        [`${api}/releases/assets/2`]: new Response(text),
      });

      expect(yield* sources.check("sport", commit).pipe(provide)).toEqual({
        commit: newer,
        package: text,
      });
      expect(calls.every((call) => !call.headers.has("authorization"))).toBe(
        true
      );
      expect(records).toEqual(before);
    })
);

it.effect(
  "installs public and private assets, previews a move, then applies it with the source token",
  () =>
    Effect.gen(function* installSources() {
      const club = yield* artifact("club", "v1");

      const bundle = (path: string) =>
        JSON.stringify({
          bundles: [{ artifact: club, path }],
          collections: ["football"],
          version: 1,
        });

      const next = "b".repeat(40);
      const original = bundle("football/plan/club");
      const moved = bundle("football/league/club");

      const tokens = [
        {
          admin: true,
          name: "admin/default",
          sha256: yield* digest("admin"),
          user: "admin",
        },
        {
          admin: false,
          name: "reader/default",
          sha256: yield* digest("reader"),
          user: "reader",
        },
      ];

      for (const input of [source, privateSource]) {
        const { service } = yield* harness();

        const { calls, provide } = github({
          [publicAsset]: new Response(original),
          [`${api}/releases/tags/scwrap-${commit}`]: Response.json(
            release(commit, 1)
          ),
          [`${api}/releases/assets/1`]: new Response(original),
          [`${api}/compare/${commit}...main?per_page=100&page=1`]:
            Response.json({
              commits: [{ sha: next }],
              status: "ahead",
              total_commits: 1,
            }),
          [`${api}/releases?per_page=100&page=1`]: Response.json([
            release(next, 2),
          ]),
          [`${api}/compare/${commit}...${next}?per_page=1`]: Response.json({
            status: "ahead",
          }),
          [`${api}/releases/assets/2`]: new Response(moved),
        });

        const send = (
          path: string,
          body?: string,
          bearer = "admin",
          extra: Record<string, string> = {}
        ) => {
          const request = new Request(new URL(path, "https://instance.test"), {
            body: body ?? null,
            headers: {
              authorization: `Bearer ${bearer}`,
              "content-type": "application/json",
              ...extra,
            },
            method: body === undefined ? "GET" : "POST",
          });

          // oxlint-disable-next-line typescript/promise-function-async -- The sandbox RPC returns a Promise.
          const identify = () =>
            Promise.resolve({
              id: club.id,
              maxRunDuration: null,
              revision: club.revision,
            });

          return serveControllerObject(
            service,
            request,
            serveDeploymentRequest(service, request, tokens, identify)
          ).pipe(provide);
        };

        const added = yield* send("/sources", JSON.stringify(input));

        const { deployToken, link } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            deployToken: Schema.String,
            link: Schema.optionalKey(Schema.String),
          })
        )(yield* Effect.promise(added.json.bind(added)));

        if (link !== undefined) {
          expect((yield* send(link, "key=read-only")).status).toBe(200);
          expect((yield* send(link)).status).toBe(410);
        }

        const reconnect = "/sources/sport/reconnect";
        expect((yield* send(reconnect, "{}", "reader")).status).toBe(403);
        const invitation = yield* send(reconnect, "{}");
        expect(invitation.status).toBe(input === source ? 409 : 200);

        const endpointToken = "/sources/update-token";

        const configured = yield* send(
          endpointToken,
          JSON.stringify({ token: "public-read" })
        );

        expect(yield* Effect.promise(configured.json.bind(configured))).toEqual(
          { configured: true }
        );
        expect(
          (yield* send(
            endpointToken,
            JSON.stringify({ token: null }),
            deployToken
          )).status
        ).toBe(401);
        expect(
          (yield* send(endpointToken, JSON.stringify({ token: "" }))).status
        ).toBe(400);

        const install = yield* send(
          "/installations",
          JSON.stringify({
            commit,
            deploymentId: "pull",
            expectedGeneration: (yield* service.catalog()).generation,
            installation: "sport",
          })
        );

        expect(install.status).toBe(200);
        const before = yield* service.catalog();

        if (input === privateSource) {
          expect(
            calls.map((call) => call.headers.get("authorization"))
          ).toEqual(["Bearer read-only", "Bearer read-only"]);

          const { link: replacement } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ link: Schema.String })
          )(yield* Effect.promise(invitation.json.bind(invitation)));

          expect((yield* send(replacement, "key=replaced")).status).toBe(200);
          expect((yield* send(replacement, "key=replay")).status).toBe(410);
        } else {
          expect(
            calls.map((call) => call.headers.get("authorization"))
          ).toEqual([null]);
        }

        calls.length = 0;
        const check = yield* send("/sources/sport/update");
        expect(yield* Effect.promise(check.json.bind(check))).toEqual({
          changed: ["football/league/club", "football/plan/club"],
          current: commit,
          latest: next,
        });
        expect(yield* service.catalog()).toEqual(before);

        const expectedToken =
          input === source ? "Bearer public-read" : "Bearer replaced";

        for (const call of calls) {
          expect(call.headers.get("authorization")).toBe(expectedToken);
        }

        const endpoint = "/installations/deploy";
        const headers = { "x-scwrap-repository": repository };
        expect(
          (yield* send(endpoint, undefined, deployToken, headers)).status
        ).toBe(200);
        expect(
          (yield* send("/sources/sport/update", undefined, deployToken)).status
        ).toBe(401);

        const map = JSON.stringify({
          mappings: "AAAA",
          names: [],
          sources: ["club.ts"],
          sourcesContent: ["// private source"],
          version: 3,
        });

        const sourceMaps = {
          releases: [
            {
              artifactDigest: club.digest,
              map,
              mapDigest: yield* digest(map),
              path: "football/league/club",
            },
          ],
          version: 1,
        };

        const payload =
          input === privateSource
            ? `{"package":${moved},"sourceMaps":${JSON.stringify(sourceMaps)}}`
            : moved;

        const pushed = yield* send(endpoint, payload, deployToken, {
          ...headers,
          "x-scwrap-commit": next,
          "x-scwrap-generation": String(before.generation),
        });

        expect(pushed.status).toBe(200);
        expect(yield* Effect.promise(pushed.text.bind(pushed))).not.toContain(
          "private source"
        );
        expect((yield* service.installation("sport"))?.sourceMapsDigest).toBe(
          input === privateSource
            ? yield* digest(JSON.stringify(sourceMaps))
            : undefined
        );

        if (input === privateSource) {
          const state = yield* send("/deployments?include=isolation,runs");
          expect(yield* Effect.promise(state.json.bind(state))).toMatchObject({
            sourceMapsDigests: {
              sport: yield* digest(JSON.stringify(sourceMaps)),
            },
          });
          const reader = yield* send("/deployments", undefined, "reader");
          expect(yield* Effect.promise(reader.text.bind(reader))).not.toContain(
            "sourceMapsDigests"
          );
        }

        expect((yield* service.installation("sport"))?.source).toEqual({
          commit: next,
          repository,
        });
        expect((yield* service.catalog()).releases.map(({ id }) => id)).toEqual(
          ["football/league/club"]
        );
      }
    })
);
