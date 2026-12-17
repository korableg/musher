/**
 * The splash's scene (`splash_scene.ts`): rows of the size asked, the same for the same time, the plaque, the limits;
 * and each renderer's rows pinned by a hash, so a change to how it is drawn shows here.
 */

import { expect, test } from 'bun:test';
import { collapseRows, plaqueRows, plaqueWidth, sceneRows, sceneSize } from '../src/cli/splash_scene.ts';

/** The cells a row takes on the terminal. */
const cells = (row: string) => Bun.stringWidth(Bun.stripANSI(row));

/** The rows as one sha256: a picture pinned without keeping it in the test. */
const sha256 = (rows: readonly string[]) => new Bun.CryptoHasher('sha256').update(rows.join('\n')).digest('hex');

test('the pictures pinned: each renderer gives the rows it gave when the layout was settled', () => {
  const scene = [
    ...sceneRows(120, 33, 0.4),
    ...sceneRows(120, 33, 1.3),
    ...sceneRows(120, 33, 2.6),
    ...sceneRows(200, 60, 1),
  ];
  const collapse = [0, 0.25, 0.5, 0.75, 1].flatMap((progress) => collapseRows(120, 33, 2.6, progress));
  const plaque = [...plaqueRows(120, 2.6), ...plaqueRows(60, 2.6)];
  expect({ scene: sha256(scene), collapse: sha256(collapse), plaque: sha256(plaque) }).toEqual({
    scene: 'd9e6663a4d4f9d0c5cce8728f319e0eea7d72d9a920b9d6378a157f5d18ccbe7',
    collapse: '8aad8f9cdd97b63fcaa6566ac8f2e96090475321f3ee1298861627b5bc8f2bd9',
    plaque: '09f42efa679250485a2ad61ae9a61e92a7981fe5a738fc1c863f631158c91a56',
  });
});

test('a frame: as many rows as asked, each exactly as wide, of half-blocks', () => {
  for (const [columns, rows] of [
    [80, 23],
    [120, 31],
    [200, 60],
  ] as const) {
    const frame = sceneRows(columns, rows, 1.7);
    expect(frame).toHaveLength(rows);
    for (const row of frame) {
      expect(cells(row)).toBe(columns);
      expect(Bun.stripANSI(row)).toBe('▀'.repeat(columns));
    }
  }
});

test('the same size and time give the same frame; a later time another', () => {
  expect(sceneRows(100, 30, 2)).toEqual(sceneRows(100, 30, 2));
  expect(sceneRows(100, 30, 2.04)).not.toEqual(sceneRows(100, 30, 2));
  expect(sceneRows(100, 30, 0)).not.toEqual(sceneRows(100, 30, 1)); // out of the dark
});

test('a colour code only where the colour changes: a row of one colour has one of each', () => {
  const black = sceneRows(100, 30, 0)[0] ?? ''; // t=0: the scene not out of the dark yet
  expect(black).toBe(`\x1b[38;2;0;0;0m\x1b[48;2;0;0;0m${'▀'.repeat(100)}\x1b[0m`);
});

test('the plaque: six rows of its own width; in a narrower window no wider than it; the same for the same time', () => {
  const plaque = plaqueRows(120, 2.5);
  expect(plaque).toHaveLength(6);
  expect(plaque.map(cells)).toEqual(Array<number>(6).fill(plaqueWidth(120)));
  expect(plaqueWidth(120)).toBeLessThan(120);
  expect(plaqueWidth(200)).toBe(plaqueWidth(120)); // its own, whatever the window's
  expect(plaqueRows(60, 2.5).map(cells)).toEqual(Array<number>(6).fill(60));
  expect(plaqueWidth(60)).toBe(60);
  expect(plaqueRows(120, 2.5)).toEqual(plaque);
});

test('the collapse: from the whole scene down to the plaque at the same time, shrinking all the way', () => {
  expect(collapseRows(120, 31, 2.5, 0)).toEqual(sceneRows(120, 31, 2.5));
  expect(collapseRows(120, 31, 2.5, 1)).toEqual(plaqueRows(120, 2.5));
  let last = { rows: 31, columns: 120 };
  for (const progress of [0.1, 0.3, 0.5, 0.7, 0.9]) {
    const frame = collapseRows(120, 31, 2.5, progress);
    const columns = cells(frame[0] ?? '');
    for (const row of frame) expect(cells(row)).toBe(columns); // a rectangle
    expect(frame.length).toBeLessThanOrEqual(last.rows);
    expect(columns).toBeLessThanOrEqual(last.columns);
    expect(frame.length).toBeGreaterThanOrEqual(6);
    expect(columns).toBeGreaterThanOrEqual(plaqueWidth(120));
    last = { rows: frame.length, columns };
  }
});

test('the size limits: the canvas at most 200 by 60, a smaller window whole', () => {
  expect(sceneSize(300, 100)).toEqual({ columns: 200, rows: 60 });
  expect(sceneSize(250, 40)).toEqual({ columns: 200, rows: 40 });
  expect(sceneSize(120, 31)).toEqual({ columns: 120, rows: 31 });
});
