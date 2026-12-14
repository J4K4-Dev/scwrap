import { Scraper } from "@scwrap/domain";
import type {
  AnyConnection,
  FolderDefinition,
  ScraperDefinition,
  ScraperHandler,
} from "@scwrap/domain";
import { Duration, Option, Stream } from "effect";
import type { Layer, Schema } from "effect";

const group = <Tag extends "Collection" | "Folder">(_tag: Tag) => ({
  make: <
    const Name extends string,
    const Children extends FolderDefinition["children"],
  >(
    name: Name,
    children: Children
  ) => ({ _tag, children, name }) as const,
});

export const Collection = group("Collection");

export const Folder = group("Folder");

export interface ReleaseSource {
  readonly id: string;
  readonly maxRunDuration?: number | undefined;
  readonly module: string;
  readonly revision: string;
}

interface Source {
  readonly module: string;
  readonly revision?: string;
}

const defaultRevision = "v1";

const worker = <
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
  E,
  R,
  ServicesError,
  Connections extends AnyConnection = never,
>(
  options: Source & {
    readonly scraper: ScraperDefinition<Tag, Input, Output, Error>;
    readonly implementation: Layer.Layer<
      ScraperHandler<ScraperDefinition<Tag, Input, Output, Error>>,
      E,
      R
    >;
    readonly services: Layer.Layer<
      | Exclude<R, AnyConnection>
      | Input["DecodingServices"]
      | Output["EncodingServices"],
      ServicesError,
      Connections
    >;
    readonly maxRunDuration?: Duration.Input;
  }
) => ({
  ...options,
  definition: options.scraper,
  id: Option.getOrThrow(Option.fromIterable(options.scraper.requests.values()))
    ._tag,
  maxRunDuration:
    options.maxRunDuration === undefined
      ? undefined
      : Duration.toMillis(options.maxRunDuration),
  revision: options.revision ?? defaultRevision,
  stream: (input: Schema.Json) =>
    Scraper.run(options.scraper, input).pipe(
      Stream.provide(options.implementation),
      Stream.provide(options.services)
    ),
});

export const Deployment = {
  worker,
} as const;
