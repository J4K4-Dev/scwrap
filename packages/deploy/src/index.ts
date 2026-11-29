// oxlint-disable typescript/no-deprecated -- This module implements or exercises the deprecated Node release API until the next minor SDK version removes it.
import { Scraper } from "@scwrap/domain";
import type { ScraperDefinition, ScraperHandler } from "@scwrap/domain";
import { Context, Duration, Predicate, Stream } from "effect";
import type { Layer, Schema } from "effect";

export interface ReleaseSource {
  readonly id: string;
  readonly maxRunDuration?: number | undefined;
  readonly module: string;
  readonly revision: string;
  readonly runner?: Promise<RunnerModule>;
}

interface BrowserSession {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>>;
}

type BrowserProvider = "browser-use";

interface Runner<Definition> {
  readonly browser: BrowserProvider | false;
  readonly run: (
    input: Schema.Json,
    session: BrowserSession,
    context?: Context.Context<never>
  ) => AsyncIterable<unknown>;
  readonly scraper: Definition;
}

interface RunnerModule<Definition = unknown> {
  readonly default: Runner<Definition>;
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
>(
  options: Source & {
    readonly scraper: ScraperDefinition<Tag, Input, Output, Error>;
    readonly implementation: Layer.Layer<
      ScraperHandler<ScraperDefinition<Tag, Input, Output, Error>>,
      E,
      R
    >;
    readonly services: Layer.Layer<
      R | Input["DecodingServices"] | Output["EncodingServices"],
      ServicesError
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

const runner = <
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
  E,
  R,
  ServicesError,
>(options: {
  readonly scraper: ScraperDefinition<Tag, Input, Output, Error>;
  readonly implementation: Layer.Layer<
    ScraperHandler<ScraperDefinition<Tag, Input, Output, Error>>,
    E,
    R
  >;
  readonly services:
    | Layer.Layer<
        NoInfer<R> | Input["DecodingServices"] | Output["EncodingServices"],
        ServicesError
      >
    | ((
        session: BrowserSession
      ) => Layer.Layer<
        NoInfer<R> | Input["DecodingServices"] | Output["EncodingServices"],
        ServicesError
      >);
  readonly browser?: BrowserProvider;
}): Runner<ScraperDefinition<Tag, Input, Output, Error>> => ({
  browser: Predicate.isFunction(options.services)
    ? (options.browser ?? "browser-use")
    : false,
  run: (input, session, context = Context.empty()) =>
    Scraper.run(options.scraper, input).pipe(
      Stream.provide(options.implementation),
      Stream.provide(
        Predicate.isFunction(options.services)
          ? options.services(session)
          : options.services
      ),
      (stream) => Stream.toAsyncIterableWith(stream, context)
    ),
  scraper: options.scraper,
});

const node = <
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
>(
  options: Source & {
    readonly scraper: ScraperDefinition<Tag, Input, Output, Error>;
    readonly runner: Promise<
      RunnerModule<NoInfer<ScraperDefinition<Tag, Input, Output, Error>>>
    >;
  }
) => ({
  ...options,
  definition: options.scraper,
  id: options.scraper.requests.keys().next().value ?? "",
  revision: options.revision ?? defaultRevision,
  stream: undefined,
});

export const Deployment = {
  /** @deprecated -- Instances run only Worker releases and refuse Node artifacts; removed in the next minor SDK version. Use Deployment.worker. */
  node,
  /** @deprecated -- Instances run only Worker releases and refuse Node artifacts; removed in the next minor SDK version. Use Deployment.worker. */
  runner,
  worker,
} as const;
