/**
 * The answer's schema as Codex takes it (strict structured output) — apart from the provider, so `musher/provider`
 * gives it without loading Codex's client.
 */

import type { JsonSchema } from '../../flow/schema.ts';
import type { JsonValue } from './codex_protocol/serde_json/JsonValue.ts';

type JsonObject = { [key in string]?: JsonValue };

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Schema = { [key in string]?: JsonValue };

/**
 * The answer schema (strict already: `AnswerSchema.json`) as Codex's structured output takes it: nullable fields
 * spelled `anyOf [T, null]` — the form proven to work live — rather than `type: [T, "null"]`.
 */
export function outputSchema(schema: JsonSchema): Schema {
  return anyOfNullable(schema as JsonValue) as Schema;
}

function anyOfNullable(node: JsonValue | undefined): JsonValue {
  if (node === undefined) return null;
  if (Array.isArray(node)) return node.map(anyOfNullable);
  if (!isObject(node)) return node;
  const out: Schema = {};
  for (const [key, value] of Object.entries(node)) {
    // name → schema maps: a field may be called "type"
    const named = (key === 'properties' || key === '$defs' || key === 'definitions') && isObject(value);
    out[key] = named
      ? Object.fromEntries(Object.entries(value).map(([name, s]) => [name, anyOfNullable(s)]))
      : anyOfNullable(value);
  }
  if (!Array.isArray(out.type) || !out.type.includes('null')) return out;
  const { type, description, title, ...rest } = out;
  const types = type.filter((t) => t !== 'null');
  const variant: Schema = { type: types.length === 1 ? (types[0] ?? null) : types, ...rest };
  return {
    ...(description !== undefined && { description }),
    ...(title !== undefined && { title }),
    anyOf: [variant, { type: 'null' }],
  };
}
