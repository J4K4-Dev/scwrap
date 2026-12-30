import type { Hurdle } from "./hurdle.js";

const onPath = (hurdle: Hurdle) =>
  `starts_with(http.request.uri.path, "/${hurdle.id}/")`;

export const edgeRules = (
  hurdles: readonly Hurdle[],
  options: { readonly host: string; readonly botManagement: boolean }
) => {
  const ruled = hurdles.flatMap((hurdle) =>
    hurdle.edge?.rule === undefined ||
    (hurdle.requires !== undefined && !options.botManagement)
      ? []
      : [{ hurdle, rule: hurdle.edge.rule }]
  );

  return {
    firewall: ruled.flatMap(({ hurdle, rule }) =>
      rule.phase === "http_request_firewall_custom"
        ? [
            {
              action: rule.action,
              description: `gym ${hurdle.id}`,
              enabled: true,
              expression: [
                `http.host eq "${options.host}"`,
                onPath(hurdle),
                ...(rule.when === undefined ? [] : [`(${rule.when})`]),
              ].join(" and "),
            },
          ]
        : []
    ),
    rateLimit: ruled.flatMap(({ hurdle, rule }) =>
      rule.phase === "http_ratelimit"
        ? [
            {
              action: "block" as const,
              description: `gym ${hurdle.id}`,
              enabled: true,
              expression: onPath(hurdle),
              ratelimit: {
                characteristics: ["cf.colo.id", "ip.src"],
                mitigationTimeout: rule.mitigationTimeout,
                period: rule.period,
                requestsPerPeriod: rule.requestsPerPeriod,
              },
            },
          ]
        : []
    ),
  };
};
