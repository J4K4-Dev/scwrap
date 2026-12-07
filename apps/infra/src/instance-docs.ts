import { instanceRequest as request } from "@scwrap/instance/stack";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Schema } from "effect";

interface DocsProps {
  readonly accountId: string;
  readonly bucketName: string;
}

type DocsResource = Resource<"Scwrap.InstanceDocs", DocsProps, DocsProps>;

const InstanceDocs = Resource<DocsResource>("Scwrap.InstanceDocs");

const prefix = "docs/";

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

export const instanceDocsProvider = Provider.succeed(InstanceDocs, {
  delete: Effect.fn("InstanceDocs.delete")(function* remove({ output }) {
    yield* Effect.forEach(
      yield* storedKeys(output),
      (key) =>
        request(output.accountId, "DELETE", objectPath(output.bucketName, key)),
      { concurrency: 8, discard: true }
    );
  }),
  diff: () => Effect.void,
  read: ({ output }) => Effect.succeed(output),
  reconcile: ({ news }) => Effect.succeed(news),
});
