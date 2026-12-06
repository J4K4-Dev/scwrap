import { Context, Effect, Option } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import type { CountryCode, ProxyRoute } from "./proxied-http-client.js";

export type FrontDeskBrowserProvider = "browser-run" | "browser-use";

export type FrontDeskFirecrawlProvider = "cloud" | "self-hosted";

export interface FrontDeskBrowserSession {
  readonly fetch: (
    input: string,
    init?: { readonly headers?: Record<string, string> }
  ) => Promise<Response>;
  readonly close: () => Promise<void>;
}

export interface FrontDeskBrowser {
  readonly session: FrontDeskBrowserSession;
  readonly sessionId: string | null;
}

export interface InstanceCredentialsService {
  readonly proxyFetch: (
    request: Request,
    route: ProxyRoute
  ) => Promise<Response>;
  readonly browserOpen: (
    provider: FrontDeskBrowserProvider,
    options: {
      readonly country?: typeof CountryCode.Type | undefined;
      readonly timeoutMinutes?: number | undefined;
    }
  ) => Promise<FrontDeskBrowser>;
  readonly aiFetch: (request: Request) => Promise<Response>;
  readonly firecrawlFetch: (
    provider: FrontDeskFirecrawlProvider,
    request: Request
  ) => Promise<Response>;
}

export const InstanceCredentials = Context.Reference<
  Option.Option<InstanceCredentialsService>
>("@scwrap/domain/InstanceCredentials", { defaultValue: Option.none });

const transportError =
  (request: HttpClientRequest.HttpClientRequest) => (cause: unknown) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        cause,
        description: cause instanceof Error ? cause.message : String(cause),
        request,
      }),
    });

export const frontDeskHttpClient = (options: {
  readonly outsideInstance: string;
  readonly annotations?: Readonly<Record<string, string>> | undefined;
  readonly send: (
    credentials: InstanceCredentialsService,
    request: Request
  ) => Promise<Response>;
}) =>
  HttpClient.make((request, url) =>
    Effect.gen(function* throughFrontDesk() {
      const credentials = yield* InstanceCredentials;

      if (Option.isNone(credentials)) {
        return yield* transportError(request)(
          new Error(options.outsideInstance)
        );
      }

      const web = yield* HttpClientRequest.toWeb(
        HttpClientRequest.setUrl(request, url)
      ).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.InvalidUrlError({ cause, request }),
            })
        )
      );

      if (options.annotations !== undefined) {
        yield* Effect.annotateCurrentSpan(options.annotations);
      }

      const response = yield* Effect.tryPromise({
        catch: transportError(request),
        // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
        try: () => options.send(credentials.value, web),
      });

      return HttpClientResponse.fromWeb(request, response);
    })
  );
