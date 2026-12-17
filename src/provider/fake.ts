/**
 * A valid answer for any answer schema, for dry runs: the first enum value, true, 0, a placeholder string, empty
 * lists, null where the field allows it — overlaid with a canned answer. For a
 * union (a `status` discriminated union) the first variant the canned answer fits is taken.
 *
 * Built from the schema's JSON Schema (`AnswerSchema.json`, what the provider would be given), checked by its zod. A
 * canned answer that fits no variant throws, the issues (the last variant's) as lines under the headline.
 */

import { z } from 'zod';
import { isRecord } from '../core/json.ts';
import type { AnswerSchema } from '../flow/schema.ts';

type Json = Record<string, unknown>;

class FakeError extends Error {
  override name = 'FakeError';
}

export function fake<T>(schema: AnswerSchema<T>, canned?: unknown): T {
  const root = schema.json as Json;
  const defs = (root.$defs ?? root.definitions ?? {}) as Record<string, Json>;
  const variants = options(root) ?? [root];
  let problem = '';
  for (const variant of variants) {
    const base = value(variant, 'value', defs);
    const merged = isRecord(base) && isRecord(canned) ? { ...base, ...canned } : (canned ?? base);
    const parsed = schema.check.safeParse(merged);
    if (parsed.success) return parsed.data;
    problem = z.prettifyError(parsed.error);
  }
  throw new FakeError(`the canned answer doesn't fit the schema:\n${problem}`);
}

function value(node: Json, name: string, defs: Record<string, Json>): unknown {
  if (typeof node.$ref === 'string') {
    const target = defs[node.$ref.split('/').at(-1) ?? ''];
    return target ? value(target, name, defs) : null;
  }
  if ('const' in node) return node.const;
  if ('default' in node) return node.default;
  if (Array.isArray(node.enum)) return node.enum[0];
  const choices = options(node);
  if (choices) {
    if (choices.some((o) => o.type === 'null')) return null;
    return choices[0] ? value(choices[0], name, defs) : null;
  }
  if (Array.isArray(node.allOf) && isRecord(node.allOf[0])) return value(node.allOf[0], name, defs);
  const type = Array.isArray(node.type) ? (node.type.includes('null') ? 'null' : node.type[0]) : node.type;
  switch (type) {
    case 'object': {
      const properties = (node.properties ?? {}) as Record<string, Json>;
      return Object.fromEntries(Object.entries(properties).map(([key, sub]) => [key, value(sub, key, defs)]));
    }
    case 'array':
      return [];
    case 'string':
      return `[dry-run] ${name}`;
    case 'integer':
    case 'number':
      return typeof node.minimum === 'number' && node.minimum > 0 ? node.minimum : 0;
    case 'boolean':
      return true;
    case 'null':
      return null;
    default:
      return null;
  }
}

function options(node: Json): Json[] | null {
  const list = node.anyOf ?? node.oneOf;
  return Array.isArray(list) ? list.filter(isRecord) : null;
}
