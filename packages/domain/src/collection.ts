import type { Schema, Stream } from "effect";

export interface ClientDefinition<
  Input extends Schema.Top = Schema.Top,
  Output extends Schema.Top = Schema.Top,
  Error extends Schema.Top = Schema.Top,
> {
  readonly requests: ReadonlyMap<
    string,
    {
      readonly _tag: string;
      readonly payloadSchema: Input;
      readonly successSchema: {
        readonly success: Output;
        readonly error: Error;
      };
    }
  >;
}

export interface WorkerDefinition {
  readonly id: string;
  readonly definition: ClientDefinition;
  readonly stream: (
    input: Schema.Json
  ) => Stream.Stream<unknown, unknown, unknown>;
}

export interface FolderDefinition {
  readonly _tag: "Folder";
  readonly name: string;
  readonly children: readonly (FolderDefinition | WorkerDefinition)[];
}

export interface CollectionDefinition {
  readonly _tag: "Collection";
  readonly name: string;
  readonly children: FolderDefinition["children"];
}
