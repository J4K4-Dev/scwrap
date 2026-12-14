import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Layer } from "effect";

import { instanceRequest } from "./instance-api.js";

export interface Archive {
  readonly accountId: string;
  readonly bucketName: string;
  readonly digest: string;
}

const archive = Resource<
  Resource<"Scwrap.InstanceToolchain", Archive, Archive>
>("Scwrap.InstanceToolchain");

const releases =
  Resource<Resource<"Scwrap.Releases", object, object>>("Scwrap.Releases");

const retired = () => Effect.die("Cloud Build resources cannot be provisioned");

export const retiredBuildProviders = Layer.merge(
  Provider.succeed(archive, {
    delete: ({ output }) =>
      instanceRequest(
        output.accountId,
        "DELETE",
        `/r2/buckets/${encodeURIComponent(output.bucketName)}/objects/${encodeURIComponent(`toolchains/${output.digest}.tgz`)}`
      ).pipe(Effect.asVoid),
    read: ({ output }) => Effect.succeed(output),
    reconcile: retired,
  }),
  Provider.succeed(releases, {
    delete: () => Effect.void,
    read: ({ output }) => Effect.succeed(output),
    reconcile: retired,
  })
);
