/**
 * nunjucks for musher's own prompt file, the supervisor's (a scenario renders its agents' prompts itself): strict
 * (`throwOnUndefined` — outputting a missing or null name is an error, not an empty string), no autoescape, Jinja-like
 * whitespace (`trimBlocks`, `lstripBlocks`). `{% include %}` and `doc()` read files relative to the config's directory.
 *
 * Unlike Jinja's StrictUndefined, nunjucks only throws when a value is *output*: `{% if missing %}` is false, not an
 * error.
 *
 * Truthiness is JavaScript's: an empty list or object is TRUE. Test a list with `{% if xs | length %}`.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import nunjucks from 'nunjucks';
import { errorMessage } from './errors.ts';

export class TemplateError extends Error {
  override name = 'TemplateError';
}

export class Templates {
  private readonly env: nunjucks.Environment;
  private readonly compiled = new Map<string, nunjucks.Template>();

  constructor(readonly baseDir: string) {
    this.env = new nunjucks.Environment(jinjaLoader(baseDir), {
      autoescape: false,
      throwOnUndefined: true,
      trimBlocks: true,
      lstripBlocks: true,
    });
    this.env.addGlobal('doc', (path: string, heading?: string) => this.doc(path, heading));
    this.env.addFilter('bullets', bullets);
  }

  render(source: string, vars: Readonly<Record<string, unknown>>): string {
    try {
      return this.template(source).render(vars).trim();
    } catch (error) {
      throw new TemplateError(errorMessage(error));
    }
  }

  renderFile(path: string, vars: Readonly<Record<string, unknown>>): string {
    try {
      return this.render(this.read(path), vars);
    } catch (error) {
      throw new TemplateError(`${path}: ${errorMessage(error)}`);
    }
  }

  /** Why the prompt file can't be used (missing, or a syntax error), or null. */
  check(path: string): string | null {
    if (!existsSync(join(this.baseDir, path))) return `no prompt file ${path}`;
    try {
      this.template(this.read(path));
      return null;
    } catch (error) {
      return `prompt ${path}: ${errorMessage(error)}`;
    }
  }

  /** A markdown file relative to the config, or the body of its `## heading` section; empty if missing. */
  doc(path: string, heading?: string): string {
    const file = join(this.baseDir, path);
    if (!existsSync(file) || !statSync(file).isFile()) return '';
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    if (heading === undefined || heading === null) return lines.join('\n').trim();
    const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
    if (start < 0) return '';
    let end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
    if (end < 0) end = lines.length;
    return lines
      .slice(start + 1, end)
      .join('\n')
      .trim();
  }

  private read(path: string): string {
    return dropTrailingNewline(readFileSync(join(this.baseDir, path), 'utf8'));
  }

  private template(source: string): nunjucks.Template {
    let template = this.compiled.get(source);
    if (template === undefined) {
      template = new nunjucks.Template(source, this.env, undefined, true); // eager: a syntax error throws here
      this.compiled.set(source, template);
    }
    return template;
  }
}

/** Files relative to the config, a single trailing newline dropped as Jinja does (`keep_trailing_newline=False`). */
function jinjaLoader(baseDir: string): nunjucks.ILoader {
  const files = new nunjucks.FileSystemLoader(baseDir, { noCache: true });
  return {
    getSource(name: string): nunjucks.LoaderSource {
      const source = files.getSource(name);
      return source && { ...source, src: dropTrailingNewline(source.src) };
    },
  };
}

function dropTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, '');
}

/** `- item` lines. */
function bullets(items: unknown): string {
  if (items === null || items === undefined) return '';
  const list = Array.isArray(items) ? items : [...(items as Iterable<unknown>)];
  return list.map((item) => `- ${String(item)}`).join('\n');
}
