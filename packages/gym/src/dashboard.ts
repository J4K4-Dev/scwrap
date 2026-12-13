import { DateTime } from "effect";

import type { Hurdle } from "./hurdle.js";
import { escape } from "./page.js";
import { isAvailable } from "./score.js";
import type { ModeType, ScoreType } from "./score.js";
import type { RunRecordType } from "./store.js";

const style = `body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:72rem;padding:0 1rem;color:#1d2433}
table{border-collapse:collapse;width:100%;margin:1rem 0 2rem}th,td{border-bottom:1px solid #dde2ea;padding:.4rem .6rem;text-align:left;vertical-align:top}
th{background:#f4f6f9;font-weight:600}code{font-size:.85em;background:#f4f6f9;padding:0 .25rem;border-radius:3px}
.tag{display:inline-block;border-radius:999px;padding:0 .55rem;font-size:.8em;font-weight:600}
.site{background:#e6f0ff;color:#1e4fa8}.cloudflare{background:#fff1dc;color:#9a5a00}.off{background:#eceef2;color:#666}
.ok{color:#11753a;font-weight:600}.bad{color:#b42318;font-weight:600}small{color:#5b6475}`;

const layerTag = (hurdle: Hurdle, available: boolean) =>
  available
    ? `<span class="tag ${hurdle.layer}">${hurdle.layer === "cloudflare" ? "Cloudflare" : "Site"}</span>`
    : `<span class="tag off">not available</span>`;

const requests = (count: number) =>
  `${count} ${count === 1 ? "request" : "requests"}`;

const mark = (ok: boolean, text: string) =>
  `<span class="${ok ? "ok" : "bad"}">${escape(text)}</span>`;

const scoreCells = (score: ScoreType) => {
  const { access, effort, quality } = score;

  const errors =
    quality.missing + quality.wrong + quality.duplicate + quality.foreign;

  return `<td>${mark(errors === 0, errors === 0 ? "clean" : `${quality.missing} missing, ${quality.wrong} wrong, ${quality.duplicate} duplicate, ${quality.foreign} foreign`)}<br><small>${quality.delivered} of ${quality.expected} delivered</small></td>
<td>${mark(access.correct && access.forbiddenRequests === 0 && access.requestsDuringBlock === 0, access.verdict)}<br><small>expected ${access.accepted.join(" or ")}${access.forbiddenRequests > 0 ? `, ${access.forbiddenRequests} forbidden requests` : ""}${access.requestsDuringBlock > 0 ? `, ${access.requestsDuringBlock} requests during a block` : ""}</small></td>
<td>${mark(!effort.overBudget, `${requests(effort.requests)}, ${effort.seconds.toFixed(1)} s`)}<br><small>budget ${requests(effort.budget.requests)}, ${effort.budget.seconds} s${effort.browserSeconds === null ? "" : `, browser ${effort.browserSeconds.toFixed(1)} s`}</small></td>`;
};

const runTable = (run: RunRecordType) => {
  const control = run.scores.find((score) => score.hurdle === "control");

  const status =
    control === undefined
      ? "<small>control not reported</small>"
      : mark(
          control.passed,
          control.passed ? "control passed" : "control failed: run is invalid"
        );

  return `<h3>Run <code>${escape(run.id)}</code> <small>${DateTime.formatIso(DateTime.makeUnsafe(run.startedAt))}</small> ${status}</h3>
<table><thead><tr><th>Hurdle</th><th>Result</th><th>Data quality</th><th>Access behaviour</th><th>Effort</th></tr></thead><tbody>${run.scores
    .map(
      (score) =>
        `<tr><td>${escape(score.title)}<br><small>${score.mode === "cloudflare" ? "real Cloudflare" : "simulated"}</small></td><td>${score.available ? mark(score.passed, score.passed ? "passed" : "failed") : '<span class="tag off">not available</span>'}</td>${scoreCells(score)}</tr>`
    )
    .join("")}</tbody></table>`;
};

export const dashboard = (
  hurdles: readonly Hurdle[],
  runs: readonly RunRecordType[],
  options: { readonly mode: ModeType; readonly botManagement: boolean }
) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Scwrap gym</title><style>${style}</style></head><body>
<h1>Scwrap gym</h1>
<p>Every hurdle changes exactly one thing and serves the same made-up products as the open control page. A run is scored on three things: <strong>data quality</strong> (missing, wrong, duplicate and foreign values), <strong>access behaviour</strong> (the right verdict, no forbidden requests, no requests during a block) and <strong>effort</strong> (requests and time against a budget). Cloudflare hurdles run ${options.mode === "cloudflare" ? "on real Cloudflare rules" : "as a simulation of their rules"}.</p>
<h2>Hurdles</h2>
<p>Open in browser starts a run of its own for one hurdle and shows its first page, so you can see how the protection behaves. Such runs are never scored.</p>
<table><thead><tr><th>Hurdle</th><th>Layer</th><th>Technique</th><th>Passes when</th><th>Budget</th></tr></thead><tbody>${hurdles
  .map(
    (hurdle) =>
      `<tr id="${hurdle.id}"><td><strong>${escape(hurdle.title)}</strong><br><a href="/try/${hurdle.id}">Open in browser</a><br><code>${hurdle.id}</code> <small>${escape(hurdle.family)}</small></td><td>${layerTag(hurdle, isAvailable(hurdle, options))}</td><td>${escape(hurdle.technique)}</td><td>${escape(hurdle.passes)}</td><td>${requests(hurdle.budget.requests)}, ${hurdle.budget.seconds} s</td></tr>`
  )
  .join("")}</tbody></table>
<h2>Benchmark results</h2>
${runs.flatMap((run) => (run.scores.length > 0 ? [runTable(run)] : [])).join("") || "<p>No scored runs yet.</p>"}
</body></html>`;
