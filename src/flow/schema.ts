/**
 * An agent answer's schema: the JSON Schema a provider's structured output is given (`json`) and the check of what the
 * agent answers (`check`). A scenario's (`AgentCall.output_schema`) is taken only in the strict form both providers
 * accept (`strictProblems`) — musher refuses the rest rather than rewrite it — and compiled to zod
 * (`z.fromJSONSchema`) for the check and the dry run's fake answer. musher's own agents (the supervisor) make theirs
 * from zod (`provider/schema.ts`).
 */

import { z, type ZodType } from 'zod';
import { errorMessage } from '../core/errors.ts';
import { isRecord } from '../core/json.ts';

export type JsonSchema = Readonly<Record<string, unknown>>;

export interface AnswerSchema<T = unknown> {
  json: JsonSchema; // what the provider is given, in the strict form
  check: ZodType<T>; // what the answer is parsed with
}

/** A scenario's answer schema musher won't take: why (the node fails before any agent of the action starts). */
export class SchemaRefused extends Error {
  override name = 'SchemaRefused';
}

const known = new Map<string, AnswerSchema>();

/** A scenario's JSON Schema as an answer schema (one per distinct schema: a step sends the same one on every call). */
export function answerSchema(json: JsonSchema): AnswerSchema {
  const key = JSON.stringify(json);
  let schema = known.get(key);
  if (schema === undefined) {
    const problems = strictProblems(json);
    if (problems.length) throw new SchemaRefused(`the answer schema isn't strict: ${problems.join('; ')}`);
    try {
      schema = { json, check: z.fromJSONSchema(json as Parameters<typeof z.fromJSONSchema>[0]) };
    } catch (error) {
      throw new SchemaRefused(`the answer schema doesn't compile: ${errorMessage(error)}`);
    }
    known.set(key, schema);
  }
  return schema;
}

const STRICT_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'anyOf',
  '$ref',
  '$defs',
  'definitions',
  'description',
  'title',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
]);

/**
 * What in a JSON Schema strict structured output doesn't take (empty: both providers accept it): the root must be an
 * object, every object closed with every property required, only the supported keywords, `$ref` alone.
 */
export function strictProblems(schema: JsonSchema): string[] {
  const problems: string[] = [];
  if (schema.type !== 'object') problems.push('$: the root must be an object');
  const walk = (node: unknown, at: string): void => {
    if (!isRecord(node)) {
      problems.push(`${at}: not a schema`);
      return;
    }
    if ('$ref' in node && Object.keys(node).length > 1) problems.push(`${at}: $ref with siblings`);
    for (const key of Object.keys(node))
      if (!STRICT_KEYWORDS.has(key)) problems.push(`${at}: unsupported keyword ${key}`);
    const props = node.properties;
    if (node.type === 'object') {
      if (!isRecord(props)) problems.push(`${at}: an object without properties`);
      else {
        if (node.additionalProperties !== false) problems.push(`${at}: additionalProperties must be false`);
        const required: unknown[] = Array.isArray(node.required) ? node.required : [];
        for (const name of Object.keys(props))
          if (!required.includes(name)) problems.push(`${at}.${name}: not required`);
      }
    }
    if (isRecord(props)) for (const [name, p] of Object.entries(props)) walk(p, `${at}.${name}`);
    for (const key of ['$defs', 'definitions']) {
      const defs = node[key];
      if (isRecord(defs)) for (const [name, d] of Object.entries(defs)) walk(d, `${at}.${key}.${name}`);
    }
    if (node.items !== undefined) walk(node.items, `${at}[]`);
    if (Array.isArray(node.anyOf)) node.anyOf.forEach((v, i) => walk(v, `${at}|${i}`));
  };
  walk(schema, '$');
  return problems;
}
