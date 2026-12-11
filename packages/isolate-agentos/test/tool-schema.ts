import * as Schema from "effect/Schema";

/**
 * Prepares an Effect Schema for a TanStack AI tool.
 *
 * @param schema - The input or output of the tool.
 * @returns A Standard Schema that validates values and describes them to the model as JSON Schema.
 */
export const toolSchema = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S
) => Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(schema));
