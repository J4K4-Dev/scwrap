import { Scraper } from "@scwrap/domain";
import type {
  AnyConnection,
  ScraperDefinition,
  ScraperHandler,
} from "@scwrap/domain";
import { Duration, Stream } from "effect";
import type { Layer, Schema } from "effect";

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
  id: options.scraper.requests.keys().next().value ?? "",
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
