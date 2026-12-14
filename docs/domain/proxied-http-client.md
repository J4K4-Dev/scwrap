---
title: Proxied HTTP client
description: ProxiedHttpClient hands out an HTTP client for a proxy route, so the Scraper decides where its requests leave from and the provider decides how.
---

`ProxiedHttpClient` is the Capability for sites that must be reached from a particular place.

It splits one decision in two:

- The **Scraper** states the **proxy route**: where its requests must leave from. That is a fact about the site.
- The **provider** decides how to satisfy the route: which proxy vendor, which credentials, which session.

## The port

```ts
type Code = typeof CountryCode.Type;

export interface ProxyRoute<Country extends Code = Code> {
  readonly country?: Country;
  readonly session?: "run" | "shared";
}

export class ProxiedHttpClient<out Covered extends Code = Code> extends Context.Service<
  ProxiedHttpClient,
  { readonly route: RouteTo<Code> }
>()(key) {
  declare readonly countries: Covered;
}
```

`route` takes a `ProxyRoute` and returns an ordinary `HttpClient`. A route has an optional country, such as `{ country: "BR" }`. An empty route, `{}`, asks for a proxy without a country. `session` says whether the route's address belongs to this Run (`"run"`, the default) or is shared by every Run (`"shared"`); [Apify Proxy](../providers/apify-proxy.md#how-a-route-becomes-a-proxy) describes how a provider applies it.

The returned client needs a `Scope`. Whatever the provider holds for it is released when that scope closes.

## Oxylabs Residential

Set `services` to `oxylabsResidential()` from `@scwrap/domain` for the default [instance connection](../instance/credentials.md#connections), or pass `{ connection: "research" }`. The same `route` and `layerHttpClient` calls work for the countries listed in `OxylabsResidentialCountry.literals`. The SDK derives a session ID per connection and country. The default includes the Run ID and requests a strict single IP for 15 minutes. A lost binding fails. `session: "shared"` requests up to 24 hours and may rotate earlier. Switching providers loses IP continuity.

## Countries are part of the type

`CountryCode` is a Schema of the ISO 3166-1 alpha-2 codes, so `{ country: "XX" }` does not compile. `ProxiedHttpClient<Covered>` names the countries a requirement needs or a provider covers:

- `ProxiedHttpClient.route({ country: "BR" })` requires `ProxiedHttpClient<"BR">`. An Implementation that routes to Brazil and the United States requires `ProxiedHttpClient<"BR"> | ProxiedHttpClient<"US">`.
- `ProxiedHttpClient.layer<"BR" | "US">(route, { countries: ["BR", "US"] })` provides `ProxiedHttpClient<"BR" | "US">`, and its `route` function receives only those countries. The list repeats the type because types vanish at run time and [a fallback](#falling-back-to-another-provider) reads it; a provider for every country leaves it out.
- A plain `ProxiedHttpClient` covers every country. `apifyProxy` is one.

A provider satisfies a requirement only when it covers the country:

```ts
const brazilAndUs = Effect.scoped(
  Effect.gen(function* brazilAndUs() {
    yield* ProxiedHttpClient.route({ country: "BR" });
    yield* ProxiedHttpClient.route({ country: "US" });
  })
);

const onlyUs = ProxiedHttpClient.layer<"US">(() => Effect.succeed(upstream), {
  countries: ["US"],
});

const uncovered = brazilAndUs.pipe(Effect.provide(onlyUs));
// Effect<void, never, ProxiedHttpClient<"BR">>
```

A Release that provides a provider without Brazil to a Scraper that routes to Brazil fails to compile, in the same way as a Release that provides no proxy at all.

## Two ways to use it

### Route the whole Implementation

When an Implementation already works with an `HttpClient`, `ProxiedHttpClient.layerHttpClient(route)` provides one from a route. The Implementation's requirement changes from `HttpClient` to `ProxiedHttpClient<"US">`, and its code does not change.

```ts
export const QuotesProxiedLive = QuotesApiLive.pipe(
  Layer.provide(ProxiedHttpClient.layerHttpClient({ country: "US" }))
);
```

In the [quotes example](../getting-started/your-first-scraper.md), import `Layer` from `effect` and `ProxiedHttpClient` from `@scwrap/domain`. Select `QuotesProxiedLive` in the Release and replace `FetchHttpClient.layer` with a provider such as [Apify Proxy](../providers/apify-proxy.md).

### Ask for a route inside the Implementation

When the Scraper needs a client per Run, for example with its own cookies, call `ProxiedHttpClient.route` where the Run starts.

```ts
const client = (yield* ProxiedHttpClient.route({ country: "BR" })).pipe(
  HttpClient.withCookiesRef(cookies)
);
```

The Implementation then requires `ProxiedHttpClient<"BR">`, and the client and its session belong to the Run's `Scope`.

## Providers

| Provider | Where it runs | Route support |
| --- | --- | --- |
| `apifyProxy` from [`@scwrap/platform-apify`](../providers/apify-proxy.md) | A Cloudflare Worker, such as a Worker release | Every country, as `ProxiedHttpClient`, for `http:` only ([Known gaps](../instance/known-gaps.md#capabilities)). |
| `apifyProxy` from [`@scwrap/platform-apify/node`](../providers/apify-proxy.md#in-node) | Node | Every country, as `ProxiedHttpClient`. |
| A fake in a test | Anywhere | Whatever the test checks. |

### Write a fake for tests

A provider is a Layer with one function. A test's provider names the countries it covers, records the routes it was asked for and returns a client that answers from memory.

```ts
const proxy = ProxiedHttpClient.layer<"BR">(
  (route) =>
    Ref.update(routes, (asked) => [...asked, route]).pipe(Effect.as(upstream)),
  { countries: ["BR"] }
);
```

Assert on the recorded routes. A test that only checks the items passes even if the Scraper bypasses the proxy.

## Falling back to another provider

`ProxiedHttpClient.firstAvailable(first, second, ...)` lists providers in order. Each route goes through the first provider that covers its country. When that provider cannot carry a request at all, a transport failure such as a missing connection or a refused proxy, the request goes to the next one, and the route stays there for its later requests.

```ts
services: ProxiedHttpClient.firstAvailable(
  apifyProxy(),
  apifyProxy({ connection: "backup" })
),
```

An answer from the site never falls back, not even a 403 or a 429: the site's answer is what the Scraper reports. A request whose body is a stream does not fall back either, because the first provider may have read it. The next provider uses its own exit address, so a [Proxy session](../providers/apify-proxy.md#how-a-route-becomes-a-proxy) does not carry over. Every fallback logs a warning in the Run's trace naming the provider that failed and why, and the request's span carries `provider.fallback`.

The list covers every country one of its providers covers. Apify Proxy is the only proxy vendor so far, so a list today falls back between two of its [connections](../instance/credentials.md#connections).

## Browsers use the same countries

A browser Implementation does not use `ProxiedHttpClient`. It opens its page in a country with `Browser.openIn`, and the requirement names the country in the same way, `Browser<"FR">`:

```ts
const page = yield* Browser.openIn({ location: "FR" });
```

See [The Browser Capability](../browser/browser.md#the-location-is-part-of-the-type).

## Source

- [proxied-http-client.ts](../../packages/domain/src/proxied-http-client.ts)
- [proxied-http-client.test.ts](../../packages/domain/test/proxied-http-client.test.ts)
