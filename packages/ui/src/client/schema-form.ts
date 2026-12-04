import { Data, Option, Schema } from "effect";

type JsonObject = Schema.JsonObject;

const isObject = Schema.is(Schema.JsonObject);

const isList = Schema.is(Schema.Array(Schema.Json));

const isString = Schema.is(Schema.String);

const isNumber = Schema.is(Schema.Finite);

const isStringList = Schema.is(Schema.Array(Schema.String));

const field = (schema: JsonObject, key: string): JsonObject => {
  const value = schema[key];

  return isObject(value) ? value : {};
};

const resolve = (
  document: Schema.Json,
  schema: Schema.Json | undefined
): JsonObject => {
  if (!isObject(schema)) {
    return {};
  }

  const reference = schema.$ref;

  if (!isString(reference) || !isObject(document)) {
    return schema;
  }

  const definitions = field(document, "definitions");
  const name = reference.split("/").at(-1) ?? "";

  return resolve(document, definitions[name]);
};

export const rootOf = (document: Schema.Json) =>
  resolve(document, isObject(document) ? (document.schema ?? document) : {});

export const describeType = (
  document: Schema.Json,
  schema: Schema.Json | undefined
): string => {
  const resolved = resolve(document, schema);
  const { anyOf, enum: allowed, items, type } = resolved;

  if (isList(allowed)) {
    return allowed.map((value) => JSON.stringify(value)).join(" | ");
  }

  if (isList(anyOf)) {
    return anyOf.map((member) => describeType(document, member)).join(" | ");
  }

  if (type === "array") {
    return `${describeType(document, items)}[]`;
  }

  return isString(type) ? type : "any";
};

export type FieldKind = "json" | "number" | "select" | "string";

export interface FormField {
  readonly name: string;
  readonly kind: FieldKind;
  readonly optional: boolean;
  readonly options: readonly string[];
  readonly hint: string;
  readonly integer: boolean;
  readonly minimum: number | undefined;
  readonly maximum: number | undefined;
  readonly pattern: string | undefined;
}

const kindOf = (schema: JsonObject): FieldKind => {
  const { enum: allowed, type } = schema;

  if (isStringList(allowed)) {
    return "select";
  }

  if (type === "string") {
    return "string";
  }

  return type === "integer" || type === "number" ? "number" : "json";
};

const numberOf = (value: Schema.Json | undefined) =>
  isNumber(value) ? value : undefined;

export const textOf = (kind: FieldKind, value: Schema.Json | undefined) => {
  if (value === undefined) {
    return "";
  }

  return kind !== "json" && isString(value) ? value : JSON.stringify(value);
};

const textsOf = (value: Schema.Json | undefined) =>
  isList(value) ? value.map((entry) => textOf("string", entry)) : [];

export const formFields = (
  inputSchema: Schema.Json
): readonly FormField[] | null => {
  const root = rootOf(inputSchema);
  const properties = field(root, "properties");

  if (root.type !== "object") {
    return null;
  }

  const required = new Set(textsOf(root.required));

  return Object.entries(properties).map(([name, raw]) => {
    const schema = resolve(inputSchema, raw);
    const kind = kindOf(schema);
    const optional = !required.has(name);
    const minimum = numberOf(schema.minimum);
    const maximum = numberOf(schema.maximum);
    const pattern = isString(schema.pattern) ? schema.pattern : undefined;

    return {
      hint: [
        optional ? "optional" : null,
        pattern === undefined ? null : `pattern ${pattern}`,
        minimum === undefined ? null : `from ${minimum}`,
        maximum === undefined ? null : `to ${maximum}`,
        kind === "json" ? `JSON: ${describeType(inputSchema, raw)}` : null,
      ]
        .filter((part) => part !== null)
        .join(" · "),
      integer: schema.type === "integer",
      kind,
      maximum,
      minimum,
      name,
      optional,
      options: textsOf(schema.enum),
      pattern,
    };
  });
};

export type FieldReading = Data.TaggedEnum<{
  Invalid: { readonly reason: string };
  Omit: Record<never, never>;
  Value: { readonly value: Schema.Json };
}>;

export const FieldRead = Data.taggedEnum<FieldReading>();

const parseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json)
);

const matches = (pattern: string, text: string) =>
  Option.liftThrowable(() => new RegExp(pattern, "u").test(text))().pipe(
    Option.getOrElse(() => true)
  );

const readNumber = (form: FormField, text: string) => {
  const number = Number(text);

  if (!Number.isFinite(number) || (form.integer && !Number.isInteger(number))) {
    return FieldRead.Invalid({
      reason: form.integer ? "not a whole number" : "not a number",
    });
  }

  if (
    (form.minimum !== undefined && number < form.minimum) ||
    (form.maximum !== undefined && number > form.maximum)
  ) {
    return FieldRead.Invalid({ reason: "out of range" });
  }

  return FieldRead.Value({ value: number });
};

export const readField = (form: FormField, text: string): FieldReading => {
  const trimmed = text.trim();

  if (trimmed === "") {
    return form.optional
      ? FieldRead.Omit()
      : FieldRead.Invalid({ reason: "required" });
  }

  if (form.kind === "json") {
    return Option.match(parseJson(trimmed), {
      onNone: () => FieldRead.Invalid({ reason: "not valid JSON" }),
      onSome: (value) => FieldRead.Value({ value }),
    });
  }

  if (form.kind === "number") {
    return readNumber(form, trimmed);
  }

  if (form.pattern !== undefined && !matches(form.pattern, trimmed)) {
    return FieldRead.Invalid({ reason: "does not match the pattern" });
  }

  return FieldRead.Value({ value: trimmed });
};

export const readJsonInput = (text: string) => parseJson(text);

export const errorTags = (errorSchema: Schema.Json): readonly string[] => {
  const root = rootOf(errorSchema);
  const members = isList(root.anyOf) ? root.anyOf : [root];

  return members.flatMap((member) => {
    const tags = field(
      field(resolve(errorSchema, member), "properties"),
      "_tag"
    ).enum;

    return isList(tags) ? tags.filter(isString).slice(0, 1) : [];
  });
};
