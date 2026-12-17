import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  parseVersion,
  isBelow,
  sdkDepsFromPackageJson,
  scanSourceText,
  scanRepo,
  scanRepos,
  SDK_NAME,
  TARGET_VERSION,
} from './scan-mcp-sdk.mjs';

test('parseVersion understands common spec forms', () => {
  assert.deepEqual(parseVersion('^1.31.0'), { major: 1, minor: 31, patch: 0 });
  assert.deepEqual(parseVersion('~1.30.2'), { major: 1, minor: 30, patch: 2 });
  assert.deepEqual(parseVersion('>=1.29.0 <2'), { major: 1, minor: 29, patch: 0 });
  assert.deepEqual(parseVersion('1.32.3'), { major: 1, minor: 32, patch: 3 });
  assert.equal(parseVersion('workspace:*'), null);
  assert.equal(parseVersion('latest'), null);
  assert.equal(parseVersion(undefined), null);
});

test('isBelow compares against 1.32.3', () => {
  assert.equal(isBelow('1.31.9'), true);
  assert.equal(isBelow('1.32.2'), true);
  assert.equal(isBelow('1.32.3'), false);
  assert.equal(isBelow('1.33.0'), false);
  assert.equal(isBelow('^1.32.3'), false);
  assert.equal(isBelow('workspace:*'), false);
});

test('sdkDepsFromPackageJson finds all dependency sections', () => {
  const deps = sdkDepsFromPackageJson({
    dependencies: { [SDK_NAME]: '^1.30.0', express: '^4.0.0' },
    devDependencies: { [SDK_NAME]: '1.32.3' },
  });
  assert.equal(deps.length, 2);
  assert.deepEqual(deps.map((d) => d.section).sort(), ['dependencies', 'devDependencies']);
});

test('sdkDepsFromPackageJson tolerates missing fields', () => {
  assert.deepEqual(sdkDepsFromPackageJson({}), []);
  assert.deepEqual(sdkDepsFromPackageJson(null), []);
});

test('scanSourceText flags EventStore with line numbers', () => {
  const src = ['import x from "y";', 'class MyEventStore {', '  eventStore = this;', '}'].join('\n');
  const findings = scanSourceText(src, 'a.ts');
  assert.equal(findings.filter((f) => f.kind === 'EventStore').length, 2);
  assert.deepEqual(findings[0], { kind: 'EventStore', file: 'a.ts', line: 2 });
});

test('scanSourceText flags createMcpExpressApp', () => {
  const findings = scanSourceText('const app = createMcpExpressApp({ x: 1 });', 'server.ts');
  assert.deepEqual(findings, [
    { kind: 'createMcpExpressApp', file: 'server.ts', line: 1 },
  ]);
});

test('scanSourceText ignores longer identifiers like superEventStoreish', () => {
  // Identifiers that merely contain the token with word chars around it should not match.
  const findings = scanSourceText('const x = superEventStoreish;', 'a.ts');
  assert.equal(findings.length, 0);
});

test('scanRepo on a package fixture detects a stale pin and copied example', () => {
  // Build a fixture in-memory by writing into a temp dir under the worktree,
  // then scanning it. Cleaned up by the test runner process at exit.
  const path = fileURLToPath(new URL('./.fixture-stale/', import.meta.url));
  fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(
    path + 'package.json',
    JSON.stringify({ dependencies: { [SDK_NAME]: '^1.31.0' } })
  );
  fs.writeFileSync(
    path + 'server.ts',
    'class EventStore {}\nconst app = createMcpExpressApp();\n'
  );
  const report = scanRepo(path);
  assert.equal(report.sdk.declared, true);
  assert.equal(report.sdk.belowTarget, true);
  assert.equal(report.counts.EventStore, 1);
  assert.equal(report.counts.createMcpExpressApp, 1);
  assert.ok(report.risks.length >= 2);
  fs.rmSync(path, { recursive: true, force: true });
});

test('scanRepos totals are additive', () => {
  const report = scanRepos(['.']);
  assert.equal(report.target, TARGET_VERSION);
  assert.equal(report.repos.length, 1);
  assert.equal(typeof report.totals.eventStore, 'number');
});
