import { expect, test } from 'bun:test';
import { checkVersion } from '../scripts/check_version.ts';

test('both package versions must be present and strictly valid SemVer', () => {
  for (const invalid of [undefined, null, 2, '', '1.2', 'v1.2.3', '1.02.3', '1.2.3-01', '1.2.3-a..b', '1.2.3+']) {
    expect(() => checkVersion(invalid, '2.0.0')).toThrow('SemVer');
    expect(() => checkVersion('1.0.0', invalid)).toThrow('SemVer');
  }
});

test('patch, minor and major increments and later prereleases pass', () => {
  checkVersion('1.2.9', '1.2.10');
  checkVersion('1.2.9', '1.3.0');
  checkVersion('1.2.9', '2.0.0');
  checkVersion('1.2.3-rc.1', '1.2.3-rc.2');
  checkVersion('1.2.3-rc.2', '1.2.3');
  checkVersion('1.2.3', '1.2.4-beta.1+001');
});

test('equal versions, downgrades and build metadata changes fail', () => {
  for (const head of ['1.2.3', '1.2.2', '1.2.3-rc.1', '1.2.3+build.2']) {
    expect(() => checkVersion('1.2.3', head)).toThrow(`base "1.2.3", head "${head}"`);
  }
});
