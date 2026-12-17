/** `errorMessage`: whatever was thrown, as text. */

import { expect, test } from 'bun:test';
import { z } from 'zod';
import { errorMessage } from '../src/core/errors.ts';

test("an error's message, anything else as text; a zod error's issues as lines, not its JSON", () => {
  expect(errorMessage(new Error('boom'))).toBe('boom');
  expect(errorMessage('plain')).toBe('plain');
  const parsed = z.object({ a: z.string() }).safeParse({ a: 1 });
  expect(parsed.error).toBeInstanceOf(z.ZodError);
  expect(errorMessage(parsed.error)).toBe('✖ Invalid input: expected string, received number\n  → at a');
});
