/**
 * An answer schema of musher's own agents (the supervisor), made from zod: the strict form structured outputs require
 * (both providers send it) — every object closed and every property required (an optional field must be given; a
 * nullable one stays nullable), no defaults, `$ref` without siblings — built from the schema's input side, what the
 * agent writes and zod then parses. A scenario's schema comes as JSON Schema, in the strict form already
 * (`flow/schema.ts`).
 */

import { z, type ZodType } from 'zod';
import { isRecord } from '../core/json.ts';
import type { AnswerSchema } from '../flow/schema.ts';

/** A zod schema as an answer schema: its strict JSON Schema for the provider, itself for the check. */
export function zodAnswer<T>(schema: ZodType<T>): AnswerSchema<T> {
  return { json: strictSchema(schema), check: schema };
}

export function strictSchema(schema: ZodType): Record<string, unknown> {
  const json = strict(z.toJSONSchema(schema, { io: 'input' }));
  if (!isRecord(json)) throw new Error('the answer schema is not a JSON object schema');
  delete json.$schema;
  return json;
}

const SAFE = Number.MAX_SAFE_INTEGER;

function strict(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strict);
  if (!isRecord(node)) return node;
  if ('$ref' in node) return { $ref: node.$ref };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'default') continue;
    // zod's safe-integer bounds: noise
    if ((key === 'minimum' && value === -SAFE) || (key === 'maximum' && value === SAFE)) continue;
    if ((key === 'properties' || key === '$defs') && isRecord(value)) {
      // name → schema: a field may be called "default"
      out[key] = Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, strict(schema)]));
    } else if (key === 'oneOf') {
      // a discriminated union's variants exclude each other anyway; strict modes take anyOf only
      out.anyOf = strict(value);
    } else {
      out[key] = strict(value);
    }
  }
  if (out.type === 'object' && isRecord(out.properties)) {
    out.additionalProperties = false;
    out.required = Object.keys(out.properties);
  }
  return out;
}
