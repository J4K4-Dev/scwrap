import { Context, Effect, Layer, Ref, Schema } from "effect";

import { Visit } from "./hurdle.js";
import type { VisitType } from "./hurdle.js";
import { Score } from "./score.js";
import type { ScoreType } from "./score.js";

export const RunRecord = Schema.Struct({
  hurdles: Schema.Array(Schema.String),
  id: Schema.String,
  scores: Schema.Array(Score),
  startedAt: Schema.Finite,
  visits: Schema.Array(Visit),
});

export type RunRecordType = typeof RunRecord.Type;

export interface Persistence {
  readonly saved: readonly RunRecordType[];
  readonly save: (run: RunRecordType) => Effect.Effect<void>;
  readonly remove: (id: string) => Effect.Effect<void>;
}

const nothingSaved: Persistence = {
  remove: () => Effect.void,
  save: () => Effect.void,
  saved: [],
};

export class GymStore extends Context.Service<
  GymStore,
  {
    readonly create: (run: RunRecordType) => Effect.Effect<void>;
    readonly run: (id: string) => Effect.Effect<RunRecordType | undefined>;
    readonly visit: (runId: string, visit: VisitType) => Effect.Effect<void>;
    readonly scored: (runId: string, score: ScoreType) => Effect.Effect<void>;
    readonly recent: Effect.Effect<readonly RunRecordType[]>;
  }
>()("@scwrap/gym/GymStore") {
  static readonly memory = (persistence = nothingSaved, keep = 50) =>
    Layer.effect(
      GymStore,
      Effect.gen(function* memory() {
        const runs = yield* Ref.make(
          persistence.saved.toSorted((a, b) => b.startedAt - a.startedAt)
        );

        const update = (
          id: string,
          change: (run: RunRecordType) => RunRecordType
        ) =>
          Ref.modify(runs, (all) => {
            const changed = all.flatMap((run) =>
              run.id === id ? [change(run)] : []
            );

            return [
              changed,
              all.map(
                (run) => changed.find(({ id: kept }) => kept === run.id) ?? run
              ),
            ] as const;
          }).pipe(Effect.flatMap(Effect.forEach(persistence.save)));

        return GymStore.of({
          create: (run) =>
            Ref.modify(runs, (all) => {
              const scored = [run, ...all].filter(
                ({ scores }) => scores.length > 0
              );

              const unscored = [run, ...all].filter(
                ({ scores }) => scores.length === 0
              );

              const dropped = new Set([
                ...scored.slice(keep),
                ...unscored.slice(keep),
              ]);

              return [
                [...dropped],
                [run, ...all].filter((kept) => !dropped.has(kept)),
              ] as const;
            }).pipe(
              Effect.flatMap((dropped) =>
                Effect.forEach(
                  dropped.map(({ id }) => id),
                  persistence.remove
                )
              ),
              Effect.andThen(persistence.save(run))
            ),
          recent: Ref.get(runs),
          run: (id) =>
            Effect.map(Ref.get(runs), (all) =>
              all.find((run) => run.id === id)
            ),
          scored: (runId, score) =>
            update(runId, (run) => ({
              ...run,
              scores: [
                ...run.scores.filter((kept) => kept.hurdle !== score.hurdle),
                score,
              ],
            })),
          visit: (runId, visit) =>
            update(runId, (run) => ({
              ...run,
              visits: [...run.visits, visit],
            })),
        });
      })
    );
}
