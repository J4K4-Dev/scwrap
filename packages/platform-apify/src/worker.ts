import { InstanceCredentials, ProxiedHttpClient } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import { Effect, Layer, Option } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

const outsideInstance =
  "apifyProxy for Workers runs only inside a Scwrap instance, whose front desk holds the proxy; use @scwrap/platform-apify/node elsewhere";

const transportError =
  (request: HttpClientRequest.HttpClientRequest) => (cause: unknown) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        cause,
        description: cause instanceof Error ? cause.message : String(cause),
        request,
      }),
    });

const routed = (proxyRoute: ProxyRoute) =>
  HttpClient.make((request, url, signal) =>
    Effect.gen(function* proxiedRequest() {
      const credentials = yield* InstanceCredentials;

      if (Option.isNone(credentials)) {
        return yield* transportError(request)(new Error(outsideInstance));
      }

      const web = yield* HttpClientRequest.toWeb(
        HttpClientRequest.setUrl(request, url),
        { signal }
      ).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.InvalidUrlError({ cause, request }),
            })
        )
      );

      yield* Effect.annotateCurrentSpan({
        "proxy.provider": "apify-proxy",
        "proxy.session": proxyRoute.session ?? "run",
        ...(proxyRoute.country === undefined
          ? undefined
          : { "proxy.country": proxyRoute.country }),
      });

      const response = yield* Effect.tryPromise({
        catch: transportError(request),
        // oxlint-disable-next-line typescript/promise-function-async -- proxyFetch is the front desk's RPC method, a Promise boundary.
        try: () => credentials.value.proxyFetch(web, proxyRoute),
      });

      return HttpClientResponse.fromWeb(request, response);
    })
  );

export const apifyProxy = Layer.succeed(ProxiedHttpClient, {
  route: (proxyRoute: ProxyRoute) => Effect.succeed(routed(proxyRoute)),
});
