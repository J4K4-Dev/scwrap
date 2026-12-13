import { DateTime, Effect, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { DeploymentError } from "./deployment-error.js";

const Release = Schema.Struct({
  assets: Schema.Array(Schema.Struct({ id: Schema.Int, name: Schema.String })),
  draft: Schema.Boolean,
  tag_name: Schema.String,
});

const Comparison = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
    })
  ),
  status: Schema.String,
  total_commits: Schema.Int,
});

const unavailable = () =>
  new DeploymentError({
    message: "GitHub release request failed",
    status: 502,
  });

const missing = () =>
  new DeploymentError({
    message: "GitHub release or bundle.scwrap not found",
    status: 404,
  });

const request = Effect.fnUntraced(function* request(
  url: string,
  token: string | undefined,
  asset: boolean
) {
  const response = yield* HttpClient.get(url, {
    headers: {
      accept: asset
        ? "application/octet-stream"
        : "application/vnd.github+json",
      authorization: token === undefined ? undefined : `Bearer ${token}`,
      "user-agent": "scwrap",
    },
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.mapError(unavailable)
  );

  if (response.status === 404) {
    return yield* missing();
  }

  if (
    response.status === 429 ||
    (response.status === 403 &&
      response.headers["x-ratelimit-remaining"] === "0")
  ) {
    const reset = DateTime.make(
      Number(response.headers["x-ratelimit-reset"]) * 1000
    );

    return yield* new DeploymentError({
      message: Option.isSome(reset)
        ? `GitHub API rate limit reached. Retry after ${DateTime.formatIso(reset.value)}.`
        : "GitHub API rate limit reached. Retry later.",
      status: 429,
    });
  }

  if (response.status !== 200 && !(asset && response.status === 302)) {
    return yield* unavailable();
  }

  return response;
});

const bundle = (release: typeof Release.Type) =>
  release.draft
    ? undefined
    : release.assets.find((asset) => asset.name === "bundle.scwrap");

export const githubReleases = (
  repository: string,
  token: string | undefined
) => {
  const base = `https://api.github.com/repos/${repository}`;

  const json = <S extends Schema.Top & { readonly DecodingServices: never }>(
    path: string,
    schema: S
  ) =>
    request(base + path, token, false).pipe(
      Effect.flatMap((response) =>
        HttpClientResponse.schemaBodyJson(schema)(response).pipe(
          Effect.mapError(unavailable)
        )
      )
    );

  const download = Effect.fnUntraced(function* download(url: string) {
    let response = yield* request(url, token, true);

    if (response.status === 302) {
      const { location } = response.headers;

      if (
        location === undefined ||
        !/^https:\/\/[a-z0-9.-]+\.githubusercontent\.com\//u.test(location)
      ) {
        return yield* unavailable();
      }

      response = yield* request(location, undefined, true);

      if (response.status !== 200) {
        return yield* unavailable();
      }
    }

    return yield* response.text.pipe(Effect.mapError(unavailable));
  });

  return {
    check: Effect.fnUntraced(function* check(commit: string) {
      const compare = (page: number) =>
        json(`/compare/${commit}...main?per_page=100&page=${page}`, Comparison);

      const first = yield* compare(1);

      if (first.status !== "ahead") {
        return null;
      }

      const published = new Map<string, number>();

      for (let page = 1; ; page += 1) {
        const releases = yield* json(
          `/releases?per_page=100&page=${page}`,
          Schema.Array(Release)
        );

        for (const release of releases) {
          const asset = bundle(release);

          if (asset !== undefined) {
            published.set(release.tag_name, asset.id);
          }
        }

        if (releases.length < 100) {
          break;
        }
      }

      if (published.size === 0) {
        return null;
      }

      for (
        let page = Math.ceil(first.total_commits / 100);
        page > 0;
        page -= 1
      ) {
        const comparison = page === 1 ? first : yield* compare(page);

        for (const { sha } of comparison.commits.toReversed()) {
          const id = published.get(`scwrap-${sha}`);

          if (id === undefined) {
            continue;
          }

          const relation = yield* json(
            `/compare/${commit}...${sha}?per_page=1`,
            Schema.Struct({ status: Schema.String })
          );

          if (relation.status === "ahead") {
            return {
              commit: sha,
              package: yield* download(`${base}/releases/assets/${id}`),
            };
          }
        }
      }

      return null;
    }),
    release: Effect.fnUntraced(function* releaseByTag(commit: string) {
      const tag = `scwrap-${commit}`;

      if (token === undefined) {
        return yield* download(
          `https://github.com/${repository}/releases/download/${tag}/bundle.scwrap`
        );
      }

      const release = yield* json(`/releases/tags/${tag}`, Release);
      const asset = bundle(release);

      if (release.tag_name !== tag || asset === undefined) {
        return yield* missing();
      }

      return yield* download(`${base}/releases/assets/${asset.id}`);
    }),
  };
};
