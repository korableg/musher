/** Command lines as a shell reads and writes them: words with their quotes off, an argv with its quotes on. */

/** Words as a shell splits them: quotes and backslashes taken off; null — a quote left open. */
export function shellWords(text: string): string[] | null {
  const words: string[] = [];
  let word = '';
  let started = false;
  let quote: string | null = null;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i] ?? '';
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < chars.length) word += chars[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === '\\' && i + 1 < chars.length) {
      word += chars[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (quote !== null) return null;
  if (started) words.push(word);
  return words;
}

/**
 * One word as a shell reads it back whole: as it is when it holds only characters no shell treats specially (letters,
 * digits, `_@%+=:,./-`), else in single quotes, a `'` in it closed, quoted and opened again.
 */
export function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`;
}

/** How a command is shown in the log: shell-quoted where needed. */
export function shellJoin(argv: readonly string[]): string {
  return argv.map(shellQuote).join(' ');
}
