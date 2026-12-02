import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Config, Effect, FileSystem, Path, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  InstanceInfrastructureError,
  instanceRequest as request,
} from "./instance-api.js";

interface DocsProps {
  readonly accountId: string;
  readonly bucketName: string;
  readonly directory: string;
  readonly digest: string;
}

type DocsResource = Resource<"Scwrap.InstanceDocs", DocsProps, DocsProps>;

export const InstanceDocs = Resource<DocsResource>("Scwrap.InstanceDocs");

const prefix = "docs/";

const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".woff2", "font/woff2"],
]);

const files = Effect.fn("InstanceDocs.files")(function* files(
  directory: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(directory, { recursive: true });

  const found = yield* Effect.filter(
    entries,
    (entry) =>
      fs
        .stat(path.join(directory, entry))
        .pipe(Effect.map((info) => info.type === "File")),
    { concurrency: 16 }
  );

  if (!found.includes("index.html")) {
    return yield* new InstanceInfrastructureError({
      message: `${directory} has no index.html. Build the docs before planning the instance.`,
    });
  }

  return found.map((entry) => entry.split(path.sep).join("/")).toSorted();
});

export const instanceDocsDigest = Effect.fn("InstanceDocs.digest")(
  function* digest(directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Digest.Digest;

    const entries = yield* Effect.forEach(
      yield* files(directory),
      (file) =>
        fs.readFile(path.join(directory, file)).pipe(
          Effect.flatMap((bytes) => crypto.digest(Digest.sha256, bytes)),
          Effect.map((bytes) => [file, Hex.encode(bytes)])
        ),
      { concurrency: 16 }
    );

    return Hex.encode(
      yield* crypto.digest(
        Digest.sha256,
        new TextEncoder().encode(JSON.stringify(entries))
      )
    );
  }
);

const objectPath = (bucketName: string, key: string) =>
  `/r2/buckets/${encodeURIComponent(bucketName)}/objects/${encodeURIComponent(key)}`;

const Listing = Schema.Struct({
  result: Schema.Array(Schema.Struct({ key: Schema.String })),
  result_info: Schema.optionalKey(
    Schema.Struct({ cursor: Schema.optionalKey(Schema.String) })
  ),
});

const storedKeys = Effect.fn("InstanceDocs.storedKeys")(function* storedKeys(
  props: DocsProps
) {
  const keys: string[] = [];
  let cursor = "";

  do {
    const response = yield* request(
      props.accountId,
      "GET",
      `/r2/buckets/${encodeURIComponent(props.bucketName)}/objects?prefix=${prefix}&per_page=1000${cursor === "" ? "" : `&cursor=${encodeURIComponent(cursor)}`}`
    );

    const page = yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Listing))
    );

    keys.push(...page.result.map(({ key }) => key));
    cursor = page.result.length === 0 ? "" : (page.result_info?.cursor ?? "");
  } while (cursor !== "");

  return keys;
});

const upload = Effect.fn("InstanceDocs.upload")(function* upload(
  props: DocsProps,
  file: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
  const bytes = yield* fs.readFile(path.join(props.directory, file));

  yield* HttpClient.execute(
    HttpClientRequest.put(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(props.accountId)}${objectPath(props.bucketName, `${prefix}${file}`)}`
    ).pipe(
      HttpClientRequest.bearerToken(Redacted.value(token)),
      HttpClientRequest.bodyUint8Array(
        bytes,
        contentTypes.get(path.extname(file)) ?? "application/octet-stream"
      )
    )
  ).pipe(
    Effect.filterOrFail(
      (response) => response.status >= 200 && response.status < 300,
      (response) =>
        new InstanceInfrastructureError({
          message: `Uploading ${file} to ${props.bucketName} returned HTTP ${response.status}.`,
        })
    )
  );
});

const removeStale = Effect.fn("InstanceDocs.removeStale")(function* removeStale(
  props: DocsProps,
  keep: ReadonlySet<string>
) {
  const stale = (yield* storedKeys(props)).filter((key) => !keep.has(key));

  yield* Effect.forEach(
    stale,
    (key) =>
      request(props.accountId, "DELETE", objectPath(props.bucketName, key)),
    { concurrency: 8, discard: true }
  );
});

export const instanceDocsProvider = Provider.succeed(InstanceDocs, {
  delete: Effect.fn("InstanceDocs.delete")(function* remove({ output }) {
    yield* removeStale(output, new Set());
  }),
  diff: () => Effect.void,
  read: ({ output }) => Effect.succeed(output),
  reconcile: Effect.fn("InstanceDocs.reconcile")(function* reconcile({ news }) {
    if ((yield* instanceDocsDigest(news.directory)) !== news.digest) {
      return yield* Effect.die(
        "The docs build changed after planning. Rebuild and plan the instance again before applying it."
      );
    }

    const uploaded = yield* files(news.directory);

    yield* Effect.forEach(uploaded, (file) => upload(news, file), {
      concurrency: 8,
      discard: true,
    });

    yield* removeStale(
      news,
      new Set(uploaded.map((file) => `${prefix}${file}`))
    );

    return news;
  }),
});
