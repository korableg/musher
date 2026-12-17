/** The lines of the agents' log (`agents.log`): each starts with the time, `YYYY-MM-DD HH:MM:SS `, local. */

export function logStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `${date} ${time}`;
}

/** `text` (its ANSI codes left out) with the current time before it, no line end. */
export function logLine(text: string): string {
  return `${logStamp(new Date())} ${Bun.stripANSI(text)}`;
}
