// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Command, Component, Router, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { ResultRecord } from "@scwrap/client/protocol";
import { Effect, Option, Schedule, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { identity } from "effect/Function";
import { HttpClient, HttpClientRequest } from "effect/http";

import { Connection, reasonOfResponse, send } from "./api.js";
import { AppRoute } from "./routes.js";
import {
  FieldRead,
  formFields,
  readField,
  readJsonInput,
  textOf,
} from "./schema-form.js";
import type { FormField } from "./schema-form.js";

const StartFormMessage = UiSchema.TaggedEnum({
  ClickedToggleJson: {},
  FailedStartRun: { reason: Schema.String },
  SubmittedForm: {},
  SucceededStartRun: { resultId: Schema.String },
  UpdatedField: { name: Schema.String, value: Schema.String },
  UpdatedJson: { value: Schema.String },
});

const stillStarting =
  "The Run is still starting; open the Runs list to find it";

const startRun = Effect.fn("scwrap/StartRun")(function* startRun({
  input,
  scraperId,
  ...connection
}: typeof Connection.Type & {
  readonly input: Schema.Json;
  readonly scraperId: string;
}) {
  const key = yield* (yield* SecureRandom.SecureRandom).uuidV4();

  const attempt = Effect.gen(function* attempt() {
    const response = yield* send(
      connection,
      HttpClientRequest.post(
        `/scrapers/${encodeURIComponent(scraperId)}/run`
      ).pipe(
        HttpClientRequest.setHeader("idempotency-key", key),
        HttpClientRequest.bodyJsonUnsafe(input)
      )
    );

    if (response.status === 409) {
      return yield* Effect.fail(stillStarting);
    }

    if (response.status !== 200 && response.status !== 202) {
      return StartFormMessage.FailedStartRun({
        reason: yield* reasonOfResponse(response),
      });
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ResultRecord)),
      Effect.match({
        onFailure: () =>
          StartFormMessage.FailedStartRun({
            reason: "The instance answered with an unreadable record",
          }),
        onSuccess: ({ resultId }) =>
          StartFormMessage.SucceededStartRun({ resultId }),
      })
    );
  });

  return yield* attempt.pipe(
    Effect.retry({
      schedule: Schedule.spaced("1 second"),
      times: 5,
      while: (reason) => reason === stillStarting,
    }),
    Effect.match({
      onFailure: (reason) => StartFormMessage.FailedStartRun({ reason }),
      onSuccess: identity,
    })
  );
});

class StartRun extends Command.Service<StartRun>()("scwrap/StartRun", {
  args: {
    ...Connection.fields,
    input: Schema.Json,
    scraperId: Schema.String,
  },
  success: StartFormMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* services() {
      const http = yield* HttpClient.HttpClient;
      const random = yield* SecureRandom.SecureRandom;

      return (args: Parameters<typeof startRun>[0]) =>
        startRun(args).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(SecureRandom.SecureRandom, random)
        );
    })
  );
}

const StartFormModel = Schema.Struct({
  failure: Schema.NullOr(Schema.String),
  json: Schema.NullOr(Schema.String),
  starting: Schema.Boolean,
  values: Schema.Record(Schema.String, Schema.String),
});

const fieldsOf = (inputSchema: Schema.Json) => formFields(inputSchema) ?? [];

const valuesOf = (inputSchema: Schema.Json, input: Schema.Json) =>
  Object.fromEntries(
    fieldsOf(inputSchema).map((form) => [
      form.name,
      textOf(
        form.kind,
        Schema.is(Schema.JsonObject)(input) ? input[form.name] : undefined
      ),
    ])
  );

const collect = (
  inputSchema: Schema.Json,
  model: typeof StartFormModel.Type
): { readonly input: Schema.Json } | { readonly problem: string } => {
  if (model.json !== null) {
    return Option.match(readJsonInput(model.json), {
      onNone: () => ({ problem: "The input is not valid JSON" }),
      onSome: (input) => ({ input }),
    });
  }

  const input: Record<string, Schema.Json> = {};
  const problems: string[] = [];

  for (const form of fieldsOf(inputSchema)) {
    FieldRead.$match(readField(form, model.values[form.name] ?? ""), {
      Invalid: ({ reason }) => {
        problems.push(`${form.name}: ${reason}`);
      },
      Omit: () => null,
      Value: ({ value }) => {
        input[form.name] = value;
      },
    });
  }

  return problems.length > 0 ? { problem: problems.join("\n") } : { input };
};

const FieldInput = <M>(
  h: Html.H<M>,
  form: FormField,
  value: string,
  updated: (payload: { readonly value: string }) => M
) => {
  if (form.kind === "select") {
    return h.select
      .value(value)
      .on("change", updated)
      .children(
        form.optional && h.option.key("").attr("value", "").children(""),
        form.options.map((option) =>
          h.option.key(option).attr("value", option).children(option)
        )
      );
  }

  if (form.kind === "json") {
    return h.textarea.attr("rows", "3").value(value).on("input", updated);
  }

  return h.input.attr("type", "text").value(value).on("input", updated);
};

export const StartForm = Html.component({
  message: StartFormMessage,
  model: StartFormModel,
  name: "StartForm",
  props: Schema.Struct({
    ...Connection.fields,
    initial: Schema.Json,
    inputSchema: Schema.Json,
    scraperId: Schema.String,
  }),
})
  .make({
    init: ($) => ({
      failure: null,
      json:
        formFields($.props.inputSchema) === null
          ? JSON.stringify($.props.initial, null, 2)
          : null,
      starting: false,
      values: valuesOf($.props.inputSchema, $.props.initial),
    }),
    update: {
      ClickedToggleJson: ($) => {
        if ($.model.json === null) {
          const collected = collect($.props.inputSchema, $.model);

          return "input" in collected
            ? $.evolve({
                failure: null,
                json: JSON.stringify(collected.input, null, 2),
              })
            : $.evolve({ failure: collected.problem });
        }

        return Option.match(readJsonInput($.model.json), {
          onNone: () => $.evolve({ failure: "The input is not valid JSON" }),
          onSome: (input) =>
            $.evolve({
              failure: null,
              json: null,
              values: valuesOf($.props.inputSchema, input),
            }),
        });
      },
      FailedStartRun: ($, { reason }) =>
        $.evolve({ failure: reason, starting: false }),
      SubmittedForm: ($) => {
        if ($.model.starting) {
          return $.model;
        }

        const collected = collect($.props.inputSchema, $.model);

        if (!("input" in collected)) {
          return $.evolve({ failure: collected.problem });
        }

        return $.evolve({ failure: null, starting: true }).run(
          StartRun.make({
            input: collected.input,
            instance: $.props.instance,
            scraperId: $.props.scraperId,
            token: $.props.token,
          })
        );
      },
      SucceededStartRun: ($, { resultId }) =>
        $.evolve({ starting: false }).run(
          Router.push(AppRoute, AppRoute.Run({ params: { resultId } })).pipe(
            Command.asNoop
          )
        ),
      UpdatedField: ($, { name, value }) =>
        $.evolve({ values: (values) => ({ ...values, [name]: value }) }),
      UpdatedJson: ($, { value }) => $.evolve({ json: value }),
    },
    view: (h, model) => {
      const fields = formFields(h.props.inputSchema);

      return h.form.on("submit", StartFormMessage.SubmittedForm()).children(
        h.div.class("row").children(
          h.h2.children("Start a Run"),
          fields !== null &&
            h.button
              .attr("type", "button")
              .on("click", StartFormMessage.ClickedToggleJson())
              .children(model.json === null ? "Edit as JSON" : "Edit as form")
        ),
        model.json === null
          ? (fields ?? []).map((form) =>
              h.label.key(form.name).children(
                h.span.children(form.name),
                FieldInput(
                  h,
                  form,
                  model.values[form.name] ?? "",
                  ({ value }) =>
                    StartFormMessage.UpdatedField({ name: form.name, value })
                ),
                form.hint !== "" && h.span.class("hint").children(form.hint)
              )
            )
          : h.textarea
              .attr("rows", "10")
              .attr("aria-label", "Input as JSON")
              .value(model.json)
              .on("input", ({ value }) =>
                StartFormMessage.UpdatedJson({ value })
              ),
        h.div.class("row").children(
          h.button
            .class("primary")
            .attr("type", "submit")
            .attr("disabled", model.starting ? "" : undefined)
            .children(model.starting ? "Starting…" : "Start Run")
        ),
        model.failure !== null && h.p.class("error").children(model.failure)
      );
    },
  })
  .pipe(Component.provide(StartRun.layer));
