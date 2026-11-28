import { Effect, Layer, Match, Predicate, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";

import { Scraper } from "./scraper-definition.js";
import type { ScraperDefinition } from "./scraper-definition.js";

class Unreachable extends Schema.TaggedClass<Unreachable>()(
  "Unreachable",
  {}
) {}

const unreachable = new Unreachable();

type Reply = string | number | Response | Unreachable;

type Respond = (
  url: URL,
  request: HttpClientRequest.HttpClientRequest
) => Reply;

type Site = Readonly<Record<string, Reply>> | Respond;

const answer = (
  site: Site,
  url: URL,
  request: HttpClientRequest.HttpClientRequest
) => {
  const reply = Predicate.isFunction(site)
    ? site(url, request)
    : (site[url.href] ?? 404);

  const respond = (response: Response) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, response));

  return Match.value(reply).pipe(
    Match.when(Match.string, (body) => respond(new Response(body))),
    Match.when(Match.number, (status) => respond(new Response("", { status }))),
    Match.when(Match.instanceOf(Response), (response) =>
      respond(response.clone())
    ),
    Match.orElse(() =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        })
      )
    )
  );
};

const layer = (site: Site) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => answer(site, url, request))
  );

const make = Effect.fnUntraced(function* make(site: Site) {
  const requests = yield* Ref.make<readonly string[]>([]);

  return {
    layer: Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Ref.update(requests, (seen) => [...seen, url.href]).pipe(
          Effect.andThen(answer(site, url, request))
        )
      )
    ),
    requests: Ref.get(requests),
  };
});

export const FakeSite = { layer, make, unreachable } as const;

const run = Effect.fnUntraced(function* run<
  Tag extends string,
  Input extends Schema.Top,
  Output extends Schema.Top,
  Error extends Schema.Top,
>(
  definition: ScraperDefinition<Tag, Input, Output, Error>,
  input: Input["Encoded"]
) {
  const items = yield* Ref.make<readonly Output["Encoded"][]>([]);
  const json = yield* Schema.decodeUnknownEffect(Schema.Json)(input);

  const failure = yield* Scraper.run(definition, json).pipe(
    Stream.runForEach((item) => Ref.update(items, (seen) => [...seen, item])),
    Effect.match({ onFailure: (error) => error, onSuccess: () => null })
  );

  return { failure, items: yield* Ref.get(items) };
}, Effect.orDie);

export const ScraperTest = { run } as const;
