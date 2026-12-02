import type * as Axiom from "@alchemy.run/axiom";

const runs = (dataset: string) => `['${dataset}']
| where name == "Runtime.run"
| extend scraper = tostring(['attributes.custom']['scwrap.scraper']), status = tostring(['attributes.custom']['scwrap.run.status']), error_tag = tostring(['attributes.custom']['scwrap.run.error_tag']), items = toint(['attributes.custom']['scwrap.run.items'])`;

const charts = (
  dataset: string
): readonly (
  | Axiom.StatisticChart
  | Axiom.TableChart
  | Axiom.TimeSeriesChart
)[] => [
  {
    id: "runs",
    name: "Runs",
    query: { apl: `${runs(dataset)}\n| summarize Runs = count()` },
    type: "Statistic",
  },
  {
    id: "failed",
    name: "Failed Runs",
    query: {
      apl: `${runs(dataset)}\n| summarize Failed = countif(status == "failed")`,
    },
    type: "Statistic",
  },
  {
    id: "unavailable-count",
    name: "Unavailable Release answers",
    query: {
      apl: `['${dataset}']
| where name == "Runtime.release" and isnotempty(['attributes.custom']['scwrap.release.unavailable'])
| summarize Unavailable = count()`,
    },
    type: "Statistic",
  },
  {
    id: "runs-by-status",
    name: "Runs by status",
    query: {
      apl: `${runs(dataset)}\n| summarize count() by bin_auto(_time), status`,
    },
    type: "TimeSeries",
  },
  {
    id: "duration",
    name: "Run duration",
    query: {
      apl: `${runs(dataset)}\n| summarize p50 = percentile(duration, 50), p95 = percentile(duration, 95) by bin_auto(_time)`,
    },
    type: "TimeSeries",
  },
  {
    id: "failures",
    name: "Failures by error tag",
    query: {
      apl: `${runs(dataset)}
| where status == "failed"
| summarize Failures = count(), Last = max(_time) by Scraper = scraper, ['Error tag'] = error_tag
| order by Failures desc`,
    },
    type: "Table",
  },
  {
    id: "scrapers",
    name: "Runs by Scraper",
    query: {
      apl: `${runs(dataset)}
| summarize Runs = count(), Failed = countif(status == "failed"), Items = sum(items), p50 = percentile(duration, 50), p95 = percentile(duration, 95), Last = max(_time) by Scraper = scraper
| order by Runs desc`,
    },
    type: "Table",
  },
  {
    id: "unavailable",
    name: "Unavailable Releases",
    query: {
      apl: `['${dataset}']
| where name == "Runtime.release" and isnotempty(['attributes.custom']['scwrap.release.unavailable'])
| summarize Answers = count(), Last = max(_time) by Scraper = tostring(['attributes.custom']['scwrap.scraper']), Revision = tostring(['attributes.custom']['scwrap.release.revision']), Reason = tostring(['attributes.custom']['scwrap.release.unavailable'])
| order by Last desc`,
    },
    type: "Table",
  },
];

const layout: readonly Axiom.LayoutCell[] = [
  { h: 3, i: "runs", w: 4, x: 0, y: 0 },
  { h: 3, i: "failed", w: 4, x: 4, y: 0 },
  { h: 3, i: "unavailable-count", w: 4, x: 8, y: 0 },
  { h: 6, i: "runs-by-status", w: 6, x: 0, y: 3 },
  { h: 6, i: "duration", w: 6, x: 6, y: 3 },
  { h: 6, i: "scrapers", w: 12, x: 0, y: 9 },
  { h: 6, i: "failures", w: 6, x: 0, y: 15 },
  { h: 6, i: "unavailable", w: 6, x: 6, y: 15 },
];

export const runsDashboard = (
  dataset: string,
  stage: string
): Axiom.DashboardProps => ({
  dashboard: {
    charts: [...charts(dataset)],
    description: `Runs, failures, durations and unavailable Releases of the Scwrap instance ${stage}, from its traces in ${dataset}.`,
    layout: [...layout],
    name: `Scwrap Runs (${stage})`,
    owner: "",
    refreshTime: 60,
    schemaVersion: 2,
    timeWindowEnd: "qr-now",
    timeWindowStart: "qr-now-7d",
  },
});
