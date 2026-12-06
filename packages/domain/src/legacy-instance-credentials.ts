import { Context, Effect, Option } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

import { Connection } from "./connection.js";
import type { FrontDeskBrowser } from "./instance-credentials.js";
import type { CountryCode, ProxyRoute } from "./proxied-http-client.js";

export interface LegacyInstanceCredentialsService {
  readonly proxyFetch: (
    request: Request,
    route: ProxyRoute
  ) => Promise<Response>;
  readonly browserOpen: (
    provider: "browser-run" | "browser-use",
    options: {
      readonly country?: typeof CountryCode.Type | undefined;
      readonly timeoutMinutes?: number | undefined;
    }
  ) => Promise<FrontDeskBrowser>;
  readonly aiFetch: (request: Request) => Promise<Response>;
  readonly firecrawlFetch: (
    provider: "cloud" | "self-hosted",
    request: Request
  ) => Promise<Response>;
}

export const InstanceCredentials = Context.Reference<
  Option.Option<LegacyInstanceCredentialsService>
>("@scwrap/domain/InstanceCredentials", { defaultValue: Option.none });

export const frontDeskHttpClient = (options: {
  readonly outsideInstance: string;
  readonly annotations?: Readonly<Record<string, string>> | undefined;
  readonly send: (
    credentials: LegacyInstanceCredentialsService,
    request: Request
  ) => Promise<Response>;
}) =>
  HttpClient.make((request, url) =>
    Effect.gen(function* throughFrontDesk() {
      const credentials = yield* InstanceCredentials;

      if (Option.isNone(credentials)) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            description: options.outsideInstance,
            request,
          }),
        });
      }

      return yield* Connection.httpClient(
        // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
        (web) => options.send(credentials.value, web),
        options.annotations
      ).execute(HttpClientRequest.setUrl(request, url));
    })
  );
