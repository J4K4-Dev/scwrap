import { NodeServices } from "@effect/platform-node";
import { curatedBuildPackages, effectVersion } from "@scwrap/deploy/protocol";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import {
  Config,
  Effect,
  FileSystem,
  Path,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  InstanceInfrastructureError,
  instanceRequest as request,
  instanceResponse as decode,
} from "./instance-api.js";

export interface ToolchainProps {
  readonly accountId: string;
  readonly bucketName: string;
  readonly digest: string;
  readonly archive?:
    | { readonly url: string; readonly sha256: string }
    | undefined;
}

type ToolchainResource = Resource<
  "Scwrap.InstanceToolchain",
  ToolchainProps,
  ToolchainProps
>;

export const InstanceToolchain = Resource<ToolchainResource>(
  "Scwrap.InstanceToolchain"
);

const sdks = [
  "ai-cloudflare",
  "browser",
  "captcha-templates",
  "client",
  "deploy",
  "domain",
  "firecrawl",
  "platform-apify",
] as const;

const repository = new URL("../../../", import.meta.url);

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.String)
    ),
    devDependencies: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.String)
    ),
  })
);

const failure = (message: string) =>
  new InstanceInfrastructureError({ message });

const run = Effect.fn("InstanceToolchain.run")(function* run(
  command: string,
  args: readonly string[],
  cwd: string
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const handle = yield* spawner.spawn(
    ChildProcess.make(command, args, { cwd })
  );

  const output = yield* handle.all.pipe(Stream.decodeText, Stream.mkString);

  if ((yield* handle.exitCode) !== 0) {
    return yield* failure(
      `${command} ${args.join(" ")} failed: ${output.slice(-2000)}`
    );
  }

  return output;
}, Effect.scoped);

const sha256 = Effect.fn("InstanceToolchain.sha256")(function* sha256(
  bytes: Uint8Array
) {
  return Hex.encode(yield* (yield* Digest.Digest).digest(Digest.sha256, bytes));
});

const inputs = Effect.fn("InstanceToolchain.inputs")(function* inputs(
  directory: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(repository);
  const packed = path.join(directory, "sdk");

  yield* fs.makeDirectory(packed);

  for (const sdk of sdks) {
    yield* run(
      "pnpm",
      ["pack", "--pack-destination", packed],
      path.join(root, "packages", sdk)
    );
  }

  const tarballs: Record<string, string> = {};
  const digests: Record<string, string> = {};

  for (const file of (yield* fs.readDirectory(packed)).toSorted()) {
    const name = /^scwrap-(?<sdk>[a-z-]+)-\d/u.exec(file)?.groups?.sdk;

    if (name === undefined) {
      return yield* failure(`Unexpected SDK tarball ${file}`);
    }

    tarballs[`@scwrap/${name}`] = `file:${path.join(packed, file)}`;
    digests[`@scwrap/${name}`] = yield* sha256(
      yield* fs.readFile(path.join(packed, file))
    );
  }

  const manifest = (file: string) =>
    fs
      .readFileString(path.join(root, file))
      .pipe(Effect.flatMap(Schema.decodeEffect(Manifest)));

  const tools = (yield* manifest("package.json")).devDependencies ?? {};

  const deploy =
    (yield* manifest("packages/deploy/package.json")).dependencies ?? {};

  const pins = {
    ...curatedBuildPackages,
    "@effect/platform-node": effectVersion,
    "@effect/tsgo": tools["@effect/tsgo"] ?? "",
    effect: effectVersion,
    esbuild: deploy.esbuild ?? "",
    typescript: tools.typescript ?? "",
  };

  const check = yield* fs.readFileString(
    yield* path.fromFileUrl(
      new URL(import.meta.resolve("@scwrap/platform-cloudflare/build-check"))
    )
  );

  const tsconfig = yield* fs.readFileString(
    path.join(root, "packages/deploy/src/build-tsconfig.json")
  );

  return {
    check,
    digest: yield* sha256(
      new TextEncoder().encode(
        JSON.stringify({
          check,
          digests,
          pins,
          tsconfig,
        })
      )
    ),
    pins,
    tarballs,
    tsconfig,
  };
});

export const instanceToolchainDigest = Effect.fn("InstanceToolchain.digest")(
  function* digest() {
    const fs = yield* FileSystem.FileSystem;

    return (yield* inputs(yield* fs.makeTempDirectoryScoped())).digest;
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

const objectKey = (digest: string) => `toolchains/${digest}.tgz`;

const objectsPath = (bucketName: string) =>
  `/r2/buckets/${encodeURIComponent(bucketName)}/objects`;

const build = Effect.fn("InstanceToolchain.build")(
  function* build(digest: string) {
    if (process.platform !== "linux" || process.arch !== "x64") {
      return yield* failure(
        "Build the instance toolchain on Linux x64, as CI does: the build Container runs Linux x64, and the Effect patch rewrites the native TypeScript binary of the host."
      );
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const input = yield* inputs(directory);

    if (input.digest !== digest) {
      return yield* Effect.die(
        "The SDKs changed after planning. Plan the instance again before applying it."
      );
    }

    const toolchain = path.join(directory, "toolchain");

    yield* fs.makeDirectory(toolchain);
    yield* fs.writeFileString(
      path.join(toolchain, "package.json"),
      JSON.stringify({
        dependencies: { ...input.tarballs, ...input.pins },
        overrides: {
          ...input.tarballs,
          "@effect/platform-node-shared": effectVersion,
        },
        private: true,
        type: "module",
      })
    );

    yield* run(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
      ],
      toolchain
    );
    yield* run(
      path.join(toolchain, "node_modules", ".bin", "effect-tsgo"),
      ["patch"],
      toolchain
    );

    for (const unused of ["oxlint", "oxlint-tsgolint", "tsrs"]) {
      yield* fs.remove(
        path.join(
          toolchain,
          "node_modules/@effect/tsgo-linux-x64/artifacts",
          unused
        ),
        { force: true, recursive: true }
      );
    }

    yield* fs.writeFileString(
      path.join(toolchain, "build-check.mjs"),
      input.check
    );
    yield* fs.writeFileString(
      path.join(toolchain, "tsconfig.base.json"),
      input.tsconfig
    );

    const archive = path.join(directory, "toolchain.tgz");

    yield* run(
      "tar",
      [
        "-czf",
        archive,
        "-C",
        toolchain,
        "node_modules",
        "package.json",
        "build-check.mjs",
        "tsconfig.base.json",
      ],
      directory
    );

    return yield* fs.readFile(archive);
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer)
);

export const buildToolchainArchive = Effect.fn("InstanceToolchain.archive")(
  function* buildToolchainArchive() {
    const digest = yield* instanceToolchainDigest();
    const archive = yield* build(digest);

    return { archive, digest, sha256: yield* sha256(archive) };
  },
  Effect.provide(NodeServices.layer)
);

const download = Effect.fn("InstanceToolchain.download")(function* download(
  archive: NonNullable<ToolchainProps["archive"]>
) {
  const bytes = yield* HttpClient.get(archive.url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.map((buffer) => new Uint8Array(buffer)),
    Effect.mapError(() =>
      failure(`Downloading the toolchain from ${archive.url} failed`)
    )
  );

  if ((yield* sha256(bytes)) !== archive.sha256) {
    return yield* failure(
      `The toolchain at ${archive.url} does not match its sha256 ${archive.sha256}`
    );
  }

  return bytes;
}, Effect.provide(Digest.layerWebCrypto));

const upload = Effect.fn("InstanceToolchain.upload")(function* upload(
  props: ToolchainProps
) {
  const existing = yield* request(
    props.accountId,
    "GET",
    `${objectsPath(props.bucketName)}?prefix=${encodeURIComponent(objectKey(props.digest))}`
  ).pipe(
    Effect.flatMap(decode(Schema.Array(Schema.Struct({ key: Schema.String }))))
  );

  if (existing.some((object) => object.key === objectKey(props.digest))) {
    return yield* Effect.void;
  }

  const archive =
    props.archive === undefined
      ? yield* build(props.digest)
      : yield* download(props.archive);

  const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");

  const response = yield* HttpClient.execute(
    HttpClientRequest.put(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(props.accountId)}${objectsPath(props.bucketName)}/${encodeURIComponent(objectKey(props.digest))}`
    ).pipe(
      HttpClientRequest.bearerToken(Redacted.value(token)),
      HttpClientRequest.bodyUint8Array(archive, "application/gzip")
    )
  );

  if (response.status < 200 || response.status >= 300) {
    return yield* failure(
      `Uploading toolchain ${props.digest} returned HTTP ${response.status}`
    );
  }

  return yield* Effect.void;
});

const remove = (props: ToolchainProps) =>
  request(
    props.accountId,
    "DELETE",
    `${objectsPath(props.bucketName)}/${encodeURIComponent(objectKey(props.digest))}`
  );

export const instanceToolchainProvider = Provider.succeed(InstanceToolchain, {
  delete: Effect.fn("InstanceToolchain.delete")(function* destroy({ output }) {
    yield* remove(output);
  }),
  diff: ({ news, olds }) =>
    Effect.succeed(
      isResolved(news) &&
        (news.accountId !== olds.accountId ||
          news.bucketName !== olds.bucketName ||
          news.digest !== olds.digest)
        ? { action: "update" }
        : undefined
    ),
  read: Effect.fn("InstanceToolchain.read")(function* read({ output }) {
    return yield* Effect.succeed(output);
  }),
  reconcile: Effect.fn("InstanceToolchain.reconcile")(function* reconcile({
    news,
    output,
  }) {
    yield* upload(news);

    if (output !== undefined && output.digest !== news.digest) {
      yield* remove(output);
    }

    return news;
  }),
});
