// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import type { ResultRecord } from "@scwrap/client/protocol";
import { Cause, Effect, Option, Schema } from "effect";
import { identity } from "effect/Function";
import { HttpClient, HttpClientRequest } from "effect/http";
import { AsyncResult } from "effect/reactivity";

import { Connection, itemsPath, reasonOfResponse, send } from "./api.js";
import { GetRun } from "./queries/get-run.js";
import { GetScraper } from "./queries/get-scraper.js";
import { ListRuns } from "./queries/list-runs.js";
import { ListScrapers } from "./queries/list-scrapers.js";
import { PreviewItems } from "./queries/preview-items.js";
import { AppRoute } from "./routes.js";
import { describeType, errorTags, rootOf, textOf } from "./schema-form.js";
import { StartForm } from "./start-form.js";
import { duration, failureOf, Release, short, Status, time } from "./view.js";

const connectionOf = (props: typeof Connection.Type) => ({
  instance: props.instance,
  token: props.token,
});

const reasonOf = (cause: Cause.Cause<string>) => String(Cause.squash(cause));

const Loading = <M>(h: Html.H<M>) => h.p.class("muted").children("Loading…");

const Failure = <M>(h: Html.H<M>, reason: string) =>
  h.p.class("error").children(reason);

const scraperHref = (scraperId: string) =>
  AppRoute.Scraper.href({ params: { scraperId } });

const runHref = (resultId: string) =>
  AppRoute.Run.href({ params: { resultId } });

const ScraperRow = Html.component({
  message: Schema.Never,
  model: Schema.Struct({}),
  name: "ScraperRow",
  props: Schema.Struct({
    ...Connection.fields,
    deployedAt: Schema.NullOr(Schema.Finite),
    digest: Schema.String,
    id: Schema.String,
    revision: Schema.String,
    sharing: Schema.String,
  }),
  queries: {
    latest: {
      args: ({ props }) => ({
        ...connectionOf(props),
        limit: 1,
        scraperId: props.id,
      }),
      query: ListRuns,
    },
  },
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const latest = AsyncResult.isSuccess(h.queries.latest)
      ? Option.fromNullishOr(h.queries.latest.value.runs[0])
      : Option.none();

    return h.tr.children(
      h.td.children(
        h.a.attr("href", scraperHref(h.props.id)).children(h.props.id)
      ),
      h.td.children(h.span.class("muted").children(h.props.sharing)),
      h.td.children(Release(h, h.props.revision, h.props.digest)),
      h.td.children(time(h.props.deployedAt)),
      h.td.children(
        AsyncResult.isSuccess(h.queries.latest)
          ? Option.match(latest, {
              onNone: () => h.span.class("muted").children("no Runs"),
              onSome: (run) =>
                h.a
                  .attr("href", runHref(run.resultId))
                  .children(Status(h, run.status)),
            })
          : h.span.class("muted").children("…")
      ),
      h.td.children(
        Option.match(latest, {
          onNone: () => "",
          onSome: (run) => time(run.startedAt),
        })
      ),
      h.td.children(
        Option.match(latest, {
          onNone: () => "",
          onSome: (run) => String(run.count),
        })
      )
    );
  },
});

export const ScrapersPage = Html.component({
  message: Schema.Never,
  model: Schema.Struct({}),
  name: "ScrapersPage",
  props: Connection,
  queries: {
    catalog: { args: ({ props }) => connectionOf(props), query: ListScrapers },
  },
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    h.section.children(
      h.h1.children("Scrapers"),
      AsyncResult.match(h.queries.catalog, {
        onFailure: ({ cause }) => Failure(h, reasonOf(cause)),
        onInitial: () => Loading(h),
        onSuccess: ({ value }) =>
          value.scrapers.length === 0
            ? h.p
                .class("muted")
                .children("This token reaches no installed Scraper.")
            : h.table.children(
                h.thead.children(
                  h.tr.children(
                    [
                      "Scraper",
                      "Shared",
                      "Release",
                      "Deployed",
                      "Latest Run",
                      "Started",
                      "Items",
                    ].map((name) => h.th.key(name).children(name))
                  )
                ),
                h.tbody.children(
                  value.scrapers.map((scraper) =>
                    ScraperRow(h, {
                      key: scraper.id,
                      props: {
                        ...connectionOf(h.props),
                        deployedAt: scraper.deployedAt ?? null,
                        digest: scraper.digest,
                        id: scraper.id,
                        revision: scraper.revision,
                        sharing: scraper.sharing ?? "private",
                      },
                    })
                  )
                )
              ),
      })
    ),
});

const RunRows = <M>(
  h: Html.H<M>,
  runs: readonly (typeof ResultRecord.Type)[]
) =>
  h.table.children(
    h.thead.children(
      h.tr.children(
        ["Status", "Started", "Duration", "Items", "Release"].map((name) =>
          h.th.key(name).children(name)
        )
      )
    ),
    h.tbody.children(
      runs.map((run) =>
        h.tr
          .key(run.resultId)
          .children(
            h.td.children(
              h.a
                .attr("href", runHref(run.resultId))
                .children(Status(h, run.status))
            ),
            h.td.children(time(run.startedAt)),
            h.td.children(duration(run)),
            h.td.children(String(run.count)),
            h.td.children(Release(h, run.revision, run.digest))
          )
      )
    )
  );

const Fields = <M>(h: Html.H<M>, document: Schema.Json) => {
  const root = rootOf(document);

  const properties = Schema.is(Schema.JsonObject)(root.properties)
    ? root.properties
    : {};

  const required = new Set(
    Array.isArray(root.required) ? root.required.map(String) : []
  );

  return h.table.children(
    h.tbody.children(
      Object.entries(properties).map(([name, schema]) =>
        h.tr
          .key(name)
          .children(
            h.td.class("mono").children(name),
            h.td.class("mono muted").children(describeType(document, schema)),
            h.td.class("muted").children(required.has(name) ? "" : "optional")
          )
      )
    )
  );
};

const ScraperPageMessage = UiSchema.TaggedEnum({
  ClickedDefinitionTab: {},
  ClickedRunsTab: {},
});

const parsedInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json)
);

export const ScraperPage = Html.component({
  message: ScraperPageMessage,
  model: Schema.Struct({ tab: Schema.Literals(["runs", "definition"]) }),
  name: "ScraperPage",
  props: Schema.Struct({
    ...Connection.fields,
    input: Schema.NullOr(Schema.String),
    scraperId: Schema.String,
  }),
  queries: {
    details: {
      args: ({ props }) => ({
        ...connectionOf(props),
        scraperId: props.scraperId,
      }),
      query: GetScraper,
    },
    runs: {
      args: ({ props }) => ({
        ...connectionOf(props),
        limit: 50,
        scraperId: props.scraperId,
      }),
      query: ListRuns,
    },
  },
}).make({
  init: () => ({ tab: "runs" as const }),
  update: {
    ClickedDefinitionTab: ($) => $.evolve({ tab: "definition" }),
    ClickedRunsTab: ($) => $.evolve({ tab: "runs" }),
  },
  view: (h, model) => {
    const { details, runs } = h.queries;

    if (!AsyncResult.isSuccess(details) || !AsyncResult.isSuccess(runs)) {
      const detailsFailure = AsyncResult.isFailure(details)
        ? details.cause
        : null;

      const failed =
        detailsFailure ?? (AsyncResult.isFailure(runs) ? runs.cause : null);

      return h.section.children(
        h.h1.children(h.props.scraperId),
        failed === null ? Loading(h) : Failure(h, reasonOf(failed))
      );
    }

    const scraper = details.value;
    const [latest] = runs.value.runs;

    const initial =
      h.props.input === null
        ? (latest?.input ?? {})
        : Option.getOrElse(parsedInput(h.props.input), () => ({}));

    const runsView =
      runs.value.runs.length === 0
        ? h.p.class("muted").children("No Runs yet.")
        : RunRows(h, runs.value.runs);

    return h.section.children(
      h.h1.children(scraper.id),
      h.dl
        .class("meta")
        .children(
          h.dt.children("Release"),
          h.dd.children(Release(h, scraper.revision, scraper.digest)),
          h.dt.children("Deployed"),
          h.dd.children(time(scraper.deployedAt)),
          h.dt.children("Longest Run"),
          h.dd.children(`${Math.round(scraper.maxRunDuration / 60_000)} min`)
        ),
      h.div.class("two").children(
        StartForm(h, {
          key: `${scraper.id}:${scraper.digest}:${h.props.input ?? latest?.resultId ?? ""}`,
          props: {
            ...connectionOf(h.props),
            initial,
            inputSchema: scraper.inputSchema,
            scraperId: scraper.id,
          },
        }),
        h.div.children(
          h.div
            .class("tabs")
            .attr("role", "tablist")
            .children(
              h.button
                .attr("type", "button")
                .attr("role", "tab")
                .attr("aria-selected", model.tab === "runs" ? "true" : "false")
                .on("click", ScraperPageMessage.ClickedRunsTab())
                .children("Runs"),
              h.button
                .attr("type", "button")
                .attr("role", "tab")
                .attr(
                  "aria-selected",
                  model.tab === "definition" ? "true" : "false"
                )
                .on("click", ScraperPageMessage.ClickedDefinitionTab())
                .children("Definition")
            ),
          model.tab === "runs"
            ? runsView
            : h.div.children(
                h.h2.children("Input"),
                Fields(h, scraper.inputSchema),
                h.h2.children("Output"),
                Fields(h, scraper.outputSchema),
                h.h2.children("Errors a Run can fail with"),
                h.p
                  .class("mono")
                  .children(
                    errorTags(scraper.errorSchema).join(", ") || "none declared"
                  )
              )
        )
      )
    );
  },
});

const RunPageMessage = UiSchema.TaggedEnum({
  ClickedDownload: {},
  CompletedDownload: { failure: Schema.NullOr(Schema.String) },
});

class DownloadItems extends Command.Service<DownloadItems>()(
  "scwrap/DownloadItems",
  {
    args: {
      ...Connection.fields,
      fileName: Schema.String,
      resultId: Schema.String,
    },
    success: RunPageMessage,
  }
) {
  static readonly layer = this.toLayer(
    HttpClient.HttpClient.pipe(
      Effect.map(
        (http) =>
          ({ fileName, resultId, ...connection }) =>
            Effect.gen(function* download() {
              const response = yield* send(
                connection,
                HttpClientRequest.get(itemsPath(resultId))
              );

              if (response.status !== 200) {
                return RunPageMessage.CompletedDownload({
                  failure: yield* reasonOfResponse(response),
                });
              }

              const bytes = yield* response.arrayBuffer.pipe(
                Effect.mapError(() => "The download broke off")
              );

              const url = URL.createObjectURL(
                new Blob([bytes], { type: "application/x-ndjson" })
              );

              const link = document.createElement("a");

              link.href = url;
              link.download = fileName;
              link.click();
              yield* Effect.sleep("10 seconds").pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    URL.revokeObjectURL(url);
                  })
                ),
                Effect.forkDetach
              );

              return RunPageMessage.CompletedDownload({ failure: null });
            }).pipe(
              Effect.match({
                onFailure: (failure) =>
                  RunPageMessage.CompletedDownload({ failure }),
                onSuccess: identity,
              }),
              Effect.provideService(HttpClient.HttpClient, http)
            )
      )
    )
  );
}

export const RunPage = Html.component({
  message: RunPageMessage,
  model: Schema.Struct({
    downloadFailure: Schema.NullOr(Schema.String),
    downloading: Schema.Boolean,
  }),
  name: "RunPage",
  props: Schema.Struct({ ...Connection.fields, resultId: Schema.String }),
  queries: {
    catalog: { args: ({ props }) => connectionOf(props), query: ListScrapers },
    items: {
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.run) &&
        queries.run.value.status !== "running"
          ? { ...connectionOf(props), resultId: props.resultId }
          : undefined,
      query: PreviewItems,
    },
    run: {
      args: ({ props }) => ({
        ...connectionOf(props),
        resultId: props.resultId,
      }),
      query: GetRun,
    },
  },
})
  .make({
    init: () => ({ downloadFailure: null, downloading: false }),
    update: {
      ClickedDownload: ($) =>
        $.model.downloading || !AsyncResult.isSuccess($.queries.run)
          ? $.model
          : $.evolve({ downloadFailure: null, downloading: true }).run(
              DownloadItems.make({
                ...connectionOf($.props),
                fileName: `${$.queries.run.value.scraper}-${$.props.resultId}.ndjson`,
                resultId: $.props.resultId,
              })
            ),
      CompletedDownload: ($, { failure }) =>
        $.evolve({ downloadFailure: failure, downloading: false }),
    },
    view: (h, model) => {
      const { catalog, items, run } = h.queries;

      if (!AsyncResult.isSuccess(run)) {
        return h.section.children(
          AsyncResult.isFailure(run)
            ? Failure(h, reasonOf(run.cause))
            : Loading(h)
        );
      }

      const record = run.value;
      const failure = failureOf(record);

      const installed = AsyncResult.isSuccess(catalog)
        ? catalog.value.scrapers.find(
            (scraper) => scraper.id === record.scraper
          )
        : undefined;

      const trace =
        record.traceUrl !== undefined && record.traceUrl.startsWith("https://")
          ? record.traceUrl
          : null;

      return h.section.children(
        h.div.class("row").children(
          h.h1.children(record.scraper),
          Status(h, record.status),
          h.a
            .class("button")
            .attr(
              "href",
              AppRoute.Scraper.href({
                params: { scraperId: record.scraper },
                search: { input: JSON.stringify(record.input) },
              })
            )
            .children("Run again")
        ),
        failure !== null &&
          h.p
            .class("error")
            .children(h.strong.children(failure.tag), " ", failure.reason),
        h.dl
          .class("meta")
          .children(
            h.dt.children("Result ID"),
            h.dd.class("mono").children(record.resultId),
            h.dt.children("Started"),
            h.dd.children(time(record.startedAt)),
            h.dt.children("Duration"),
            h.dd.children(duration(record)),
            h.dt.children("Items"),
            h.dd.children(String(record.count)),
            h.dt.children("Release"),
            h.dd.children(
              Release(h, record.revision, record.digest),
              installed !== undefined &&
                installed.digest !== record.digest &&
                h.span
                  .class("muted")
                  .children(
                    ` · replaced since by ${installed.revision} ${short(installed.digest)}`
                  )
            ),
            h.dt.children("Started by"),
            h.dd.children(record.tokenName ?? "unrecorded"),
            h.dt.children("Trace"),
            h.dd.children(
              trace === null
                ? h.span.class("muted").children("none")
                : h.a
                    .attr("href", trace)
                    .attr("rel", "noreferrer")
                    .attr("target", "_blank")
                    .children("Open trace")
            )
          ),
        h.h2.children("Input"),
        h.pre.children(JSON.stringify(record.input, null, 2)),
        record.status === "running"
          ? h.p.class("muted").children("Waiting for the Run to end…")
          : AsyncResult.match(items, {
              onFailure: ({ cause }) => Failure(h, reasonOf(cause)),
              onInitial: () => Loading(h),
              onSuccess: ({ value }) => {
                const columns = [
                  ...new Set(
                    value.flatMap((item) =>
                      Schema.is(Schema.JsonObject)(item)
                        ? Object.keys(item)
                        : ["value"]
                    )
                  ),
                ];

                return h.div.children(
                  h.div.class("row").children(
                    h.h2.children(
                      value.length < record.count
                        ? `First ${value.length} of ${record.count} items`
                        : `${value.length} items`
                    ),
                    record.count > 0 &&
                      h.button
                        .attr("type", "button")
                        .attr("disabled", model.downloading ? "" : undefined)
                        .on("click", RunPageMessage.ClickedDownload())
                        .children(`Download all ${record.count} items`)
                  ),
                  model.downloadFailure !== null &&
                    Failure(h, model.downloadFailure),
                  value.length > 0 &&
                    h.div.class("scroll").children(
                      h.table.class("items").children(
                        h.thead.children(
                          h.tr.children(
                            columns.map((name) =>
                              h.th.key(name).class("mono").children(name)
                            )
                          )
                        ),
                        h.tbody.children(
                          value.map((item, index) =>
                            h.tr.key(String(index)).children(
                              columns.map((name) => {
                                const cell = Schema.is(Schema.JsonObject)(item)
                                  ? item[name]
                                  : item;

                                const text =
                                  cell === undefined || cell === null
                                    ? ""
                                    : textOf("string", cell);

                                return h.td
                                  .key(name)
                                  .attr("title", text)
                                  .children(text);
                              })
                            )
                          )
                        )
                      )
                    )
                );
              },
            })
      );
    },
  })
  .pipe(Component.provide(DownloadItems.layer));
