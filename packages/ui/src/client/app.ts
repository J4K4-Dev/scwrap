// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Component, Head, Router } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Redacted, Schema } from "effect";

import { AppMessage, Secret } from "./app-message.js";
import { CheckConnection } from "./check-connection.js";
import { ForgetToken } from "./forget-token.js";
import { RunPage, ScraperPage, ScrapersPage } from "./pages.js";
import { ProbeOrigin } from "./probe-origin.js";
import { AppRoute } from "./routes.js";

const Connected = Schema.Struct({ instance: Schema.String, token: Secret });

const AppProps = Schema.Struct({
  instance: Schema.String,
  origin: Schema.String,
  route: AppRoute,
  token: Schema.String,
});

const AppModel = Schema.Struct({
  connecting: Schema.Boolean,
  connection: Schema.NullOr(Connected),
  failure: Schema.NullOr(Schema.String),
  form: Connected,
  route: AppRoute,
});

const normalized = (instance: string) => instance.trim().replace(/\/+$/u, "");

const Page = <M>(
  h: Html.H<M>,
  route: typeof AppRoute.Type,
  connection: { readonly instance: string; readonly token: string }
) =>
  AppRoute.match(route, {
    NotFound: () => h.p.class("muted").children("Nothing here."),
    Run: ({ params }) =>
      RunPage(h, {
        key: `run:${params.resultId}`,
        props: { ...connection, resultId: params.resultId },
      }),
    Scraper: ({ params, search }) =>
      ScraperPage(h, {
        key: `scraper:${params.scraperId}`,
        props: {
          ...connection,
          input: search.input ?? null,
          scraperId: params.scraperId,
        },
      }),
    Scrapers: () => ScrapersPage(h, { key: "scrapers", props: connection }),
  });

const Crumb = (route: typeof AppRoute.Type) =>
  AppRoute.match(route, {
    NotFound: () => null,
    Run: ({ params }) => params.resultId.slice(0, 8),
    Scraper: ({ params }) => params.scraperId,
    Scrapers: () => null,
  });

export const App = Html.component({
  message: AppMessage,
  model: AppModel,
  name: "App",
  props: AppProps,
})
  .make({
    head: ({ model }) => [
      Head.title(
        model.connection === null
          ? "Scwrap"
          : `Scwrap · ${new URL(model.connection.instance).host}`
      ),
    ],
    init: ($) => {
      const form = {
        instance: $.props.instance,
        token: Redacted.make($.props.token),
      };

      const model = {
        connecting: false,
        connection: null,
        failure: null,
        form,
        route: $.props.route,
      };

      if ($.props.instance !== "" && $.props.token !== "") {
        return $.set({ ...model, connecting: true }).run(
          CheckConnection.make(form)
        );
      }

      return $.props.instance === ""
        ? $.set(model).run(ProbeOrigin.make({ origin: $.props.origin }))
        : model;
    },
    subscriptions: ({ model }) => [
      Router.subscription(AppRoute, model.route, (route) =>
        AppMessage.ChangedRoute({ route })
      ),
    ],
    update: {
      ChangedRoute: ($, { route }) => $.evolve({ route }),
      ClickedDisconnect: ($) =>
        $.evolve({
          connection: null,
          form: { instance: $.model.form.instance, token: Redacted.make("") },
        }).run(ForgetToken.make()),
      CompletedProbeOrigin: ($, { origin }) =>
        origin === null || $.model.form.instance !== ""
          ? $.model
          : $.evolve({ form: { instance: origin, token: $.model.form.token } }),
      FailedCheckConnection: ($, { reason }) =>
        $.evolve({ connecting: false, failure: reason }),
      SubmittedConnect: ($) =>
        $.model.connecting
          ? $.model
          : $.evolve({ connecting: true, failure: null }).run(
              CheckConnection.make({
                instance: normalized($.model.form.instance),
                token: $.model.form.token,
              })
            ),
      SucceededCheckConnection: ($, { instance, token }) =>
        $.evolve({
          connecting: false,
          connection: { instance, token },
          failure: null,
        }),
      UpdatedInstance: ($, { value }) =>
        $.evolve({ form: { instance: value, token: $.model.form.token } }),
      UpdatedToken: ($, { value }) =>
        $.evolve({ form: { instance: $.model.form.instance, token: value } }),
    },
    view: (h, model) => {
      const { connection } = model;
      const crumb = Crumb(model.route);

      return h.div.children(
        h.header
          .attr("id", "bar")
          .children(
            h.nav
              .class("crumbs")
              .children(
                h.a
                  .attr("href", AppRoute.Scrapers.href())
                  .children(
                    connection === null
                      ? "Scwrap"
                      : new URL(connection.instance).host
                  ),
                crumb !== null && [
                  h.span.class("sep").children("/"),
                  h.span.children(crumb),
                ]
              ),
            connection !== null &&
              h.button
                .attr("type", "button")
                .on("click", AppMessage.ClickedDisconnect())
                .children("Disconnect")
          ),
        h.main.attr("id", "view").children(
          connection === null
            ? h.form
                .class("connect")
                .on("submit", AppMessage.SubmittedConnect())
                .children(
                  h.h1.children("Connect to an instance"),
                  h.p
                    .class("muted")
                    .children(
                      "Use a token with run access, such as an access table entry's. It stays in this tab and is sent only to the instance."
                    ),
                  h.label.children(
                    "Instance URL",
                    h.input
                      .attr("type", "url")
                      .attr("name", "instance")
                      .attr("placeholder", "https://scwrap.example.com")
                      .attr("autocomplete", "url")
                      .value(model.form.instance)
                      .on("input", ({ value }) =>
                        AppMessage.UpdatedInstance({ value })
                      )
                  ),
                  h.label.children(
                    "Token",
                    h.input
                      .attr("type", "password")
                      .attr("name", "token")
                      .attr("autocomplete", "off")
                      .value(Redacted.value(model.form.token))
                      .on("input", ({ value }) =>
                        AppMessage.UpdatedToken({ value: Redacted.make(value) })
                      )
                  ),
                  h.button
                    .class("primary")
                    .attr("type", "submit")
                    .attr("disabled", model.connecting ? "" : undefined)
                    .children(model.connecting ? "Connecting…" : "Connect"),
                  model.failure !== null &&
                    h.p.class("error").children(model.failure)
                )
            : Page(h, model.route, {
                instance: connection.instance,
                token: Redacted.value(connection.token),
              })
        )
      );
    },
  })
  .pipe(
    Component.provide([
      CheckConnection.layer,
      ProbeOrigin.layer,
      ForgetToken.layer,
    ])
  );
