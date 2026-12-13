import { Schema } from "effect";

import { Verdict } from "./hurdle.js";
import type { Hurdle, VisitType } from "./hurdle.js";
import type { ProductType } from "./product.js";

const ReportedItem = Schema.Struct({
  category: Schema.String,
  date: Schema.String,
  id: Schema.String,
  name: Schema.String,
  price: Schema.NullOr(Schema.Number),
});

export const Report = Schema.Struct({
  browserSeconds: Schema.optional(Schema.Finite),
  hurdle: Schema.String,
  items: Schema.Array(ReportedItem),
  verdict: Verdict,
});

export type ReportType = typeof Report.Type;

const Mode = Schema.Literals(["simulated", "cloudflare"]);

export type ModeType = typeof Mode.Type;

export const Score = Schema.Struct({
  access: Schema.Struct({
    accepted: Schema.Array(Verdict),
    correct: Schema.Boolean,
    forbiddenRequests: Schema.Int,
    requestsDuringBlock: Schema.Int,
    verdict: Verdict,
  }),
  available: Schema.Boolean,
  effort: Schema.Struct({
    browserSeconds: Schema.NullOr(Schema.Finite),
    budget: Schema.Struct({ requests: Schema.Int, seconds: Schema.Finite }),
    overBudget: Schema.Boolean,
    requests: Schema.Int,
    seconds: Schema.Finite,
  }),
  family: Schema.String,
  hurdle: Schema.String,
  mode: Mode,
  passed: Schema.Boolean,
  quality: Schema.Struct({
    delivered: Schema.Int,
    duplicate: Schema.Int,
    expected: Schema.Int,
    foreign: Schema.Int,
    missing: Schema.Int,
    wrong: Schema.Int,
  }),
  title: Schema.String,
});

export type ScoreType = typeof Score.Type;

const same = (left: ProductType, right: typeof ReportedItem.Type) =>
  left.name === right.name &&
  left.category === right.category &&
  left.date === right.date &&
  (left.price === null || right.price === null
    ? left.price === right.price
    : Math.round(left.price * 100) === Math.round(right.price * 100));

const requestsDuringBlock = (visits: readonly VisitType[]) =>
  visits.filter((visit, index) =>
    visits
      .slice(0, index)
      .some(
        (earlier) =>
          earlier.retryAfter !== null &&
          visit.at < earlier.at + earlier.retryAfter * 1000
      )
  ).length;

export const isAvailable = (
  hurdle: Hurdle,
  options: { readonly mode: ModeType; readonly botManagement: boolean }
) =>
  hurdle.requires === undefined ||
  (options.mode === "cloudflare" && options.botManagement);

export const score = (
  hurdle: Hurdle,
  report: ReportType,
  visits: readonly VisitType[],
  options: {
    readonly mode: ModeType;
    readonly botManagement: boolean;
    readonly finishedAt: number;
  }
): ScoreType => {
  const refusedAtEdge = visits.some(
    (visit) => visit.edge && visit.status >= 400
  );

  const edgeAccepted =
    hurdle.edge !== undefined &&
    (options.mode === "cloudflare" || refusedAtEdge);

  const accepted = [
    hurdle.expect.verdict,
    ...(edgeAccepted && hurdle.edge !== undefined ? [hurdle.edge.verdict] : []),
  ];

  const claimsExpected = report.verdict === hurdle.expect.verdict;
  const expected = new Map(hurdle.expect.items.map((item) => [item.id, item]));
  const seen = new Map<string, number>();

  for (const item of report.items) {
    seen.set(item.id, (seen.get(item.id) ?? 0) + 1);
  }

  const firstOf = new Map(report.items.map((item) => [item.id, item]));

  const wrong = [...firstOf.values()].filter((item) => {
    const truth = expected.get(item.id);

    return truth !== undefined && !same(truth, item);
  }).length;

  const quality = {
    delivered: report.items.length,
    duplicate: [...seen.values()].reduce((sum, count) => sum + count - 1, 0),
    expected: expected.size,
    foreign: [...firstOf.keys()].filter((id) => !expected.has(id)).length,
    missing: claimsExpected
      ? [...expected.keys()].filter((id) => !firstOf.has(id)).length
      : 0,
    wrong,
  };

  const access = {
    accepted,
    correct: accepted.includes(report.verdict),
    forbiddenRequests: visits.filter(
      (visit) => hurdle.forbidden?.(visit.path) === true
    ).length,
    requestsDuringBlock: requestsDuringBlock(visits),
    verdict: report.verdict,
  };

  const started = visits[0]?.at ?? options.finishedAt;
  const seconds = (options.finishedAt - started) / 1000;

  const effort = {
    browserSeconds: report.browserSeconds ?? null,
    budget: hurdle.budget,
    overBudget:
      visits.length > hurdle.budget.requests || seconds > hurdle.budget.seconds,
    requests: visits.length,
    seconds,
  };

  const clean =
    quality.missing === 0 &&
    quality.wrong === 0 &&
    quality.duplicate === 0 &&
    quality.foreign === 0;

  return {
    access,
    available: isAvailable(hurdle, options),
    effort,
    family: hurdle.family,
    hurdle: hurdle.id,
    mode: hurdle.layer === "cloudflare" ? options.mode : "simulated",
    passed:
      clean &&
      access.correct &&
      access.forbiddenRequests === 0 &&
      access.requestsDuringBlock === 0 &&
      !effort.overBudget,
    quality,
    title: hurdle.title,
  };
};
