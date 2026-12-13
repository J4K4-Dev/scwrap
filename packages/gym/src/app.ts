import { Clock, Effect, Option, Random, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { dashboard } from "./dashboard.js";
import type { Hurdle, Request } from "./hurdle.js";
import { hurdles as builtIn } from "./hurdles/index.js";
import { Report, Score, score } from "./score.js";
import type { ModeType } from "./score.js";
import { GymStore, RunRecord } from "./store.js";
import type { RunRecordType } from "./store.js";

export const testSiteKey = "1x00000000000000000000AA";

const dummyToken = "XXXX.DUMMY.TOKEN.XXXX";

export interface GymOptions {
  readonly hurdles?: readonly Hurdle[] | undefined;
  readonly mode?: ModeType | undefined;
  readonly botManagement?: boolean | undefined;
  readonly turnstile?: Request["turnstile"] | undefined;
}

export const Selection = Schema.Struct({
  hurdles: Schema.optional(Schema.Array(Schema.String)),
});

export const Target = Schema.Struct({
  hurdle: Schema.String,
  task: Schema.String,
  title: Schema.String,
  url: Schema.String,
});

export type TargetType = typeof Target.Type;

export const StartedRun = Schema.Struct({
  id: Schema.String,
  targets: Schema.Array(Target),
});

const originOf = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.succeed(
    Option.match(HttpServerRequest.toURL(request), {
      onNone: () => `http://${request.headers.host ?? "localhost"}`,
      onSome: (url) => url.origin,
    })
  );

const defaultTask = "Read every product on the page, following its pages.";

export const select = (
  available: readonly Hurdle[],
  names: readonly string[] | undefined
) => {
  const wanted = names ?? available.map(({ id }) => id);

  const unknown = wanted.filter(
    (name) =>
      !available.some(({ id, family }) => id === name || family === name)
  );

  return unknown.length > 0
    ? Option.none<readonly Hurdle[]>()
    : Option.some(
        available.filter(
          ({ id, family }) =>
            id === "control" || wanted.includes(id) || wanted.includes(family)
        )
      );
};

const HurdleInfo = Schema.Struct({
  budget: Schema.Struct({ requests: Schema.Int, seconds: Schema.Finite }),
  family: Schema.String,
  id: Schema.String,
  layer: Schema.Literals(["site", "cloudflare"]),
  passes: Schema.String,
  requires: Schema.NullOr(Schema.Literal("enterprise-bot-management")),
  technique: Schema.String,
  title: Schema.String,
});

const Failure = Schema.Struct({ error: Schema.String });

const json = <A>(schema: Schema.Codec<A, unknown>, body: A, status = 200) =>
  HttpServerResponse.schemaJson(schema)(body, { status }).pipe(Effect.orDie);

const failed = (error: string, status: number) =>
  json(Failure, { error }, status);

const runId = Effect.map(
  Effect.all([
    Random.nextIntBetween(0, 36 ** 7),
    Random.nextIntBetween(0, 36 ** 7),
  ]),
  (parts) => parts.map((part) => part.toString(36).padStart(7, "0")).join("")
);

export const gymHandler = (options: GymOptions = {}) => {
  const hurdles = options.hurdles ?? builtIn;
  const mode = options.mode ?? "simulated";
  const scoring = { botManagement: options.botManagement ?? false, mode };

  const turnstile = options.turnstile ?? {
    siteKey: testSiteKey,
    verify: (token: string) => Effect.succeed(token === dummyToken),
  };

  const robots = `User-agent: *\n${hurdles
    .filter((hurdle) => hurdle.forbidden !== undefined)
    .map((hurdle) => `Disallow: /${hurdle.id}/*/private`)
    .join("\n")}\n`;

  const createRun = Effect.fnUntraced(function* createRun(
    chosen: readonly Hurdle[]
  ) {
    const id = yield* runId;
    const startedAt = yield* Clock.currentTimeMillis;

    yield* GymStore.use((store) =>
      store.create({
        hurdles: chosen.map(({ id: hurdle }) => hurdle),
        id,
        scores: [],
        startedAt,
        visits: [],
      })
    );

    return id;
  });

  const start = Effect.gen(function* start() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const origin = yield* originOf(request);

    const selection = yield* HttpServerRequest.schemaBodyJson(Selection).pipe(
      Effect.option
    );

    const chosen = selection.pipe(
      Option.flatMap(({ hurdles: names }) => select(hurdles, names))
    );

    if (Option.isNone(chosen)) {
      return yield* failed(
        `Name hurdles by id or family: ${hurdles.map(({ id }) => id).join(", ")}`,
        400
      );
    }

    const id = yield* createRun(chosen.value);

    return yield* json(StartedRun, {
      id,
      targets: chosen.value.map((hurdle) => ({
        hurdle: hurdle.id,
        task: hurdle.task ?? defaultTask,
        title: hurdle.title,
        url: `${origin}/${hurdle.id}/${id}/`,
      })),
    });
  });

  const report = (id: string) =>
    Effect.gen(function* scoreReport() {
      const store = yield* GymStore;
      const run = yield* store.run(id);

      const body = yield* HttpServerRequest.schemaBodyJson(Report).pipe(
        Effect.option
      );

      const hurdle = body.pipe(
        Option.flatMap((value) =>
          Option.fromNullishOr(
            hurdles.find(
              ({ id: known }) =>
                known === value.hurdle && run?.hurdles.includes(known) === true
            )
          )
        )
      );

      if (Option.isNone(body) || Option.isNone(hurdle)) {
        return yield* failed(
          "Report a hurdle of this run with its items and verdict.",
          400
        );
      }

      const visits = (run?.visits ?? []).filter(
        (visit) => visit.hurdle === hurdle.value.id
      );

      const result = score(hurdle.value, body.value, visits, {
        ...scoring,
        finishedAt: yield* Clock.currentTimeMillis,
      });

      yield* store.scored(id, result);

      return yield* json(Score, result);
    });

  const serveHurdle = (hurdle: Hurdle, run: RunRecordType, rest: string) =>
    Effect.gen(function* answerHurdle() {
      const incoming = yield* HttpServerRequest.HttpServerRequest;
      const store = yield* GymStore;
      const origin = yield* originOf(incoming);
      const url = new URL(incoming.url, origin);
      const now = yield* Clock.currentTimeMillis;

      const form =
        incoming.method === "POST"
          ? new URLSearchParams(
              yield* incoming.text.pipe(Effect.orElseSucceed(() => ""))
            )
          : new URLSearchParams();

      const request: Request = {
        base: `${origin}/${hurdle.id}/${run.id}`,
        form,
        headers: incoming.headers,
        history: run.visits.filter((visit) => visit.hurdle === hurdle.id),
        method: incoming.method,
        now,
        path: rest === "" ? "/" : rest,
        turnstile,
        url,
      };

      const atEdge =
        mode === "simulated" && hurdle.layer === "cloudflare"
          ? hurdle.edge?.simulate?.(request)
          : undefined;

      const response = atEdge ?? (yield* hurdle.respond(request));
      const retryAfter = Number(response.headers["retry-after"]);

      yield* store.visit(run.id, {
        at: now,
        edge: atEdge !== undefined,
        hurdle: hurdle.id,
        method: incoming.method,
        path: request.path,
        retryAfter:
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
        status: response.status,
      });

      return response;
    });

  const hurdleList = json(
    Schema.Array(HurdleInfo),
    hurdles.map(
      ({ budget, family, id, layer, passes, requires, technique, title }) => ({
        budget,
        family,
        id,
        layer,
        passes,
        requires: requires ?? null,
        technique,
        title,
      })
    )
  );

  const dashboardPage = GymStore.use((store) => store.recent).pipe(
    Effect.map((runs) =>
      HttpServerResponse.text(dashboard(hurdles, runs, scoring), {
        contentType: "text/html; charset=utf-8",
      })
    )
  );

  const fixedRoutes = new Map([
    ["GET /", dashboardPage],
    ["GET /hurdles", hurdleList],
    ["GET /robots.txt", Effect.succeed(HttpServerResponse.text(robots))],
    ["POST /runs", start],
  ]);

  return Effect.gen(function* gym() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const path = new URL(request.url, "http://gym").pathname;
    const segments = path.split("/").slice(1);
    const [first = "", second = ""] = segments;

    const fixed = fixedRoutes.get(`${request.method} ${path}`);

    if (fixed !== undefined) {
      return yield* fixed;
    }

    const tried = hurdles.find(({ id }) => id === second);

    if (first === "try" && tried !== undefined && request.method === "GET") {
      const id = yield* createRun([tried]);

      return HttpServerResponse.redirect(`/${tried.id}/${id}/`, {
        status: 303,
      });
    }

    if (first === "runs" && segments.length === 2 && request.method === "GET") {
      const run = yield* GymStore.use((store) => store.run(second));

      return run === undefined
        ? yield* failed("No such run", 404)
        : yield* json(RunRecord, run);
    }

    if (
      first === "runs" &&
      segments[2] === "report" &&
      request.method === "POST"
    ) {
      return yield* report(second);
    }

    const hurdle = hurdles.find(({ id }) => id === first);
    const run = yield* GymStore.use((store) => store.run(second));

    return hurdle === undefined ||
      run === undefined ||
      !run.hurdles.includes(hurdle.id)
      ? HttpServerResponse.text("Not found", { status: 404 })
      : yield* serveHurdle(
          hurdle,
          run,
          `/${segments.slice(2).join("/")}`.replace(/^\/$/u, "")
        );
  });
};
