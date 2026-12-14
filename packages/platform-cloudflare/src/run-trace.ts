import { Exit, Predicate, Schema, Tracer } from "effect";

const limit = 10;

const SafeStepName = Schema.Literals([
  "Browser.clickUntilChanged",
  "Browser.firstAvailable",
  "Browser.navigate",
  "Browser.session",
  "Download.bytes",
  "Download.json",
  "Download.text",
  "Firecrawl.map",
  "Firecrawl.scrape",
  "Scrape.extract",
  "Scrape.fetch",
  "Scrape.render",
  "Scraper.run",
  "TextCaptchaSolver.firstConfident",
  "TextCaptchaSolver.fromDecisionModel",
  "WebSearch.search",
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "custom",
]);

const known = Schema.is(SafeStepName);

const Step = Schema.Struct({
  durationMs: Schema.Int,
  failed: Schema.Boolean,
  name: SafeStepName,
});

const TraceSummary = Schema.Struct({
  steps: Schema.Array(Step).check(Schema.isMaxLength(limit)),
  total: Schema.Int,
});

export const TraceMetadata = Schema.Struct({
  traceSummary: Schema.optionalKey(TraceSummary),
});

export const runTrace = (delegate: Tracer.Tracer) => {
  const steps: (typeof Step.Type)[] = [];
  let total = 0;

  const tracer = Tracer.make({
    context: delegate.context,
    span(options) {
      const span = delegate.span(options);
      const end = span.end.bind(span);

      span.end = (time, exit) => {
        if (
          Predicate.isTagged(span.status, "Started") &&
          options.name !== "Sandbox.run"
        ) {
          const name =
            options.kind === "client"
              ? options.name.split(" ", 1)[0]
              : options.name;

          total += 1;
          steps.push({
            durationMs: Math.max(
              0,
              Math.round(Number(time - options.startTime) / 1_000_000)
            ),
            failed: Exit.isFailure(exit),
            name: known(name) ? name : "custom",
          });
          steps.sort(
            (left, right) =>
              Number(right.failed) - Number(left.failed) ||
              right.durationMs - left.durationMs
          );

          if (steps.length > limit) {
            steps.pop();
          }
        }

        end(time, exit);
      };

      return span;
    },
  });

  return { summary: () => ({ steps, total }), tracer };
};
