import { NodeServices } from "@effect/platform-node";
import { collectSource, createDeployer } from "@scwrap/deploy/client";
import { BuildRequest, digest } from "@scwrap/deploy/protocol";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import type { Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";

import {
  InstanceInfrastructureError,
  isLegacyTokenState,
} from "./instance-api.js";

export interface ReleasesProps {
  readonly url: string;
  readonly token: Redacted.Redacted;
  readonly toolchain: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface Installed {
  readonly digest: string;
  readonly scraper: string;
}

export interface ReleasesAttributes {
  readonly url: string;
  readonly token: Redacted.Redacted;
  readonly toolchain: string;
  readonly installed: Readonly<Record<string, Installed>>;
}

type ReleaseSetResource = Resource<
  "Scwrap.Releases",
  ReleasesProps,
  ReleasesAttributes
>;

const ReleaseSet = Resource<ReleaseSetResource>("Scwrap.Releases");

const services = Layer.mergeAll(
  NodeServices.layer,
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto
);

const fail = (message: string) => new InstanceInfrastructureError({ message });

const sourceOf = Effect.fn("Releases.source")(function* sourceOf(file: string) {
  const source = yield* collectSource(file).pipe(
    Effect.mapError((error) => fail(`Cannot read ${file}: ${String(error)}`))
  );

  return {
    digest: yield* digest(JSON.stringify(source)).pipe(Effect.orDie),
    request: BuildRequest.make({ ...source, deploy: true, owner: "scwrap" }),
  };
});

const install = Effect.fn("Releases.install")(function* install(
  props: ReleasesProps,
  file: string
) {
  const deployer = createDeployer({
    instance: props.url,
    token: props.token,
  });

  const { request } = yield* sourceOf(file);
  const status = yield* deployer.build(request);

  if (status.status === "failed") {
    return yield* fail(`${file} failed to build:\n${status.diagnostics}`);
  }

  if (status.scraper === undefined || status.deployment?.status !== "active") {
    return yield* fail(
      `${file} built but did not deploy (${status.deployment?.status ?? status.status}). Run alchemy deploy again to finish it.`
    );
  }

  yield* Effect.logInfo(
    `Deployed ${status.scraper.id} ${status.scraper.revision} from ${file}`
  );

  return status.scraper.id;
});

const uninstall = Effect.fn("Releases.uninstall")(function* uninstall(
  props: Pick<ReleasesProps, "url" | "token">,
  scraper: string
) {
  const deployer = createDeployer({
    instance: props.url,
    token: props.token,
  });

  const { generation } = yield* deployer.readDeployments();

  const status = yield* deployer.submit({
    deploymentId: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
    expectedGeneration: generation,
    remove: scraper,
  });

  if (status.status !== "active") {
    return yield* fail(
      `Removing ${scraper} is ${status.status}. Run alchemy deploy again to finish it.`
    );
  }

  return yield* Effect.logInfo(`Removed ${scraper}`);
});

export const releasesProvider = Provider.succeed(ReleaseSet, {
  delete: Effect.fn("Releases.delete")(function* remove({ output }) {
    const token = isLegacyTokenState(output)
      ? output.deployerToken
      : output.token;

    for (const { scraper } of Object.values(output.installed)) {
      yield* uninstall({ token, url: output.url }, scraper);
    }
  }, Effect.provide(services)),
  diff: ({ news, olds, output }) =>
    Effect.succeed(
      isResolved(news) &&
        news.url === olds.url &&
        news.toolchain === output?.toolchain &&
        Schema.toEquivalence(Schema.Record(Schema.String, Schema.String))(
          news.files,
          olds.files
        )
        ? { action: "noop" as const }
        : { action: "update" as const }
    ),
  read: ({ output }) => Effect.succeed(output),
  reconcile: Effect.fn("Releases.reconcile")(function* reconcile({
    news,
    output,
  }) {
    const before = output?.installed ?? {};
    const rebuild = output?.toolchain !== news.toolchain;
    const installed: Record<string, Installed> = {};

    for (const [file, sourceDigest] of Object.entries(news.files)) {
      const previous = before[file];

      installed[file] =
        !rebuild && previous?.digest === sourceDigest
          ? previous
          : { digest: sourceDigest, scraper: yield* install(news, file) };
    }

    const kept = new Set(
      Object.values(installed).map(({ scraper }) => scraper)
    );

    for (const { scraper } of Object.values(before)) {
      if (!kept.has(scraper)) {
        yield* uninstall(news, scraper);
      }
    }

    return {
      installed,
      token: news.token,
      toolchain: news.toolchain,
      url: news.url,
    };
  }, Effect.provide(services)),
});

export const Releases = Effect.fn("Releases")(
  function* Releases(
    id: string,
    props: {
      readonly instance: {
        readonly url: Input<string>;
        readonly adminToken: Input<Redacted.Redacted>;
        readonly toolchain: Input<string>;
      };
      readonly from: URL;
    }
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* path.fromFileUrl(props.from);

    const modules = (yield* fs.readDirectory(directory))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .toSorted()
      .map((name) => path.relative(process.cwd(), path.join(directory, name)));

    const files: Record<string, string> = {};

    for (const file of modules) {
      files[file] = (yield* sourceOf(file)).digest;
    }

    return yield* ReleaseSet(id, {
      files,
      token: props.instance.adminToken,
      toolchain: props.instance.toolchain,
      url: props.instance.url,
    });
  },
  Effect.orDie,
  Effect.provide(services)
);
