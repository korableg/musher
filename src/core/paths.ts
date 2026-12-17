/** A path as the kernel resolves it, whether or not all of it exists yet: what checks and mounts must agree on. */

import { lstatSync, readlinkSync } from 'node:fs';

/**
 * The path made absolute, symlinks resolved as far as the path exists, the rest appended as is. `..` is applied after
 * the symlinks before it are resolved (`a/link/..` is the directory above the link's target), as the kernel does.
 */
export function resolvePath(p: string): string {
  const [path] = joinRealpath('', p.startsWith('/') ? p : `${process.cwd()}/${p}`, new Map());
  return path || '/';
}

/** Resolves `rest` onto `path` component by component: `..` is applied after the symlinks before it are resolved. */
function joinRealpath(path: string, rest: string, seen: Map<string, string | null>): [string, boolean] {
  if (rest.startsWith('/')) {
    rest = rest.slice(1);
    path = '/';
  }
  while (rest) {
    let name: string;
    [name, , rest] = partition(rest, '/');
    if (!name || name === '.') continue;
    if (name === '..') {
      if (path) {
        [path, name] = splitPath(path);
        if (name === '..') path = joinPath(path, '../..');
      } else {
        path = '..';
      }
      continue;
    }
    const newpath = joinPath(path, name);
    let isLink: boolean;
    try {
      isLink = lstatSync(newpath).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (!isLink) {
      path = newpath;
      continue;
    }
    if (seen.has(newpath)) {
      const known = seen.get(newpath);
      if (known != null) {
        path = known;
        continue;
      }
      return [joinPath(newpath, rest), false]; // a symlink loop
    }
    seen.set(newpath, null);
    let ok: boolean;
    [path, ok] = joinRealpath(path, readlinkSync(newpath), seen);
    if (!ok) return [joinPath(path, rest), false];
    seen.set(newpath, path);
  }
  return [path, true];
}

function joinPath(a: string, b: string): string {
  if (b.startsWith('/')) return b;
  if (!a || a.endsWith('/')) return a + b;
  return `${a}/${b}`;
}

function splitPath(p: string): [string, string] {
  const i = p.lastIndexOf('/') + 1;
  let head = p.slice(0, i);
  const tail = p.slice(i);
  if (head && head !== '/'.repeat(head.length)) head = head.replace(/\/+$/, '');
  return [head, tail];
}

/** `s` cut at the first `sep`: what is before it, `sep`, what is after it (`s`, "", "" when there is none). */
function partition(s: string, sep: string): [string, string, string] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, '', ''] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}
