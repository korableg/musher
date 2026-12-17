import { z } from 'zod';

/** The message of whatever was thrown: an Error's own (a zod error's issues as lines), anything else as text. */
export function errorMessage(error: unknown): string {
  if (error instanceof z.ZodError) return z.prettifyError(error);
  return error instanceof Error ? error.message : String(error);
}
