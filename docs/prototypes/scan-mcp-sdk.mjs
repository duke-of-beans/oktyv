#!/usr/bin/env node
// Prototype scanner for wo-20261217-888bc23e.
//
// Reports, per repository:
//   - the pinned version of @modelcontextprotocol/sdk
//   - whether that pin predates 1.32.3
//   - any copied EventStore implementation / `eventStore` wiring
//   - any createMcpExpressApp use
//
// The 1.32.3 changes that matter here:
//   * EventStore stream IDs changed. A store copied from the old example can
//     now replay duplicate messages after a reconnect.
//   * Compressed request bodies are refused with HTTP 415. Anything that
//     relied on sending gzip/deflate bodies to the MCP endpoint breaks.
//
// Usage:
//   node docs/prototypes/scan-mcp-sdk.mjs [repo-root ...]
//   node docs/prototypes/scan-mcp-sdk.mjs --ci [repo-root ...]
//
// With no arguments it scans the current working directory. Prints a JSON
// report on stdout. Without --ci it always exits 0 (findings are data). With
// --ci it exits 1 when a repo that declares the SDK has a pin below
// TARGET_VERSION or still carries an EventStore (the copied-example hazard).

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const SDK_NAME = '@modelcontextprotocol/sdk';
export const TARGET_VERSION = '1.32.3';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  'vendor',
  // The scanner itself lives in a prototypes dir and legitimately mentions
  // EventStore; exclude prototype dirs so self-scans stay honest.
  'prototypes',
]);

const SOURCE_EXT = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
]);

// Pull the first numeric version triple out of a dependency spec such as
// "^1.31.0", "~1.30.2", ">=1.29.0 <2", "1.32.3", or "workspace:*".
// Returns null when no version can be found (e.g. "latest", "*", "workspace:*").
export function parseVersion(spec) {
  if (typeof spec !== 'string') return null;
  const m = spec.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function cmp(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

// True when `version` is strictly older than `target`.
export function isBelow(version, target = TARGET_VERSION) {
  const v = typeof version === 'string' ? parseVersion(version) : version;
  const t = parseVersion(target);
  if (!v || !t) return false;
  return cmp(v, t) < 0;
}

// Extract every @modelcontextprotocol/sdk dependency declaration from a
// parsed package.json object. Returns [{ spec, section }].
export function sdkDepsFromPackageJson(pkg) {
  const sections = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ];
  const out = [];
  for (const section of sections) {
    const deps = pkg && pkg[section];
    if (deps && typeof deps === 'object' && typeof deps[SDK_NAME] === 'string') {
      out.push({ spec: deps[SDK_NAME], section });
    }
  }
  return out;
}

// Inspect a single source file's text for the two 1.32.3 hazards.
// `rel` is only used for reporting. Line numbers are 1-based.
export function scanSourceText(text, rel = '<text>') {
  const findings = [];
  const lines = text.split(/\r?\n/);
  // Match the token as a whole word, allowing a camelCase prefix such as
  // MyEventStore, but not a longer identifier such as superEventStoreish.
  const eventStore = /(EventStore|eventStore)(?![A-Za-z0-9])/;
  const createApp = /createMcpExpressApp/;
  for (let i = 0; i < lines.length; i++) {
    if (eventStore.test(lines[i])) {
      findings.push({ kind: 'EventStore', file: rel, line: i + 1 });
    }
    if (createApp.test(lines[i])) {
      findings.push({ kind: 'createMcpExpressApp', file: rel, line: i + 1 });
    }
  }
  return findings;
}

function walk(root) {
  const files = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  }
  return files;
}

// Scan one repository root. Pure read-only.
export function scanRepo(root) {
  const abs = resolve(root);
  const pkgPath = join(abs, 'package.json');
  let pkg = null;
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch {
      pkg = null;
    }
  }

  const deps = pkg ? sdkDepsFromPackageJson(pkg) : [];
  const pinned = deps.map((d) => d.spec);
  const worstBelow = deps.some((d) => {
    const v = parseVersion(d.spec);
    return v ? isBelow(v) : false;
  });

  const findings = [];
  let sourceFiles = 0;
  for (const full of walk(abs)) {
    const dot = full.lastIndexOf('.');
    const ext = dot >= 0 ? full.slice(dot) : '';
    const isPkg = full.endsWith('package.json');
    if (!SOURCE_EXT.has(ext) && !isPkg) continue;
    if (isPkg) continue; // dependency declarations are handled above
    sourceFiles++;
    let text;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    findings.push(...scanSourceText(text, relative(abs, full)));
  }

  const hasEventStore = findings.some((f) => f.kind === 'EventStore');
  const hasCreateApp = findings.some((f) => f.kind === 'createMcpExpressApp');

  const risks = [];
  if (hasEventStore) {
    risks.push(
      'EventStore present: on 1.32.3 the streams rule changed, so a store copied from the old example can repeat/replay messages. Review stream IDs before upgrading.'
    );
  }
  if (hasCreateApp) {
    risks.push(
      'createMcpExpressApp present: 1.32.3 refuses compressed request bodies with HTTP 415. Check clients that send Content-Encoding.'
    );
  }
  if (deps.length > 0 && worstBelow) {
    risks.push(
      `Pinned @modelcontextprotocol/sdk is below ${TARGET_VERSION}; the two rules above apply on upgrade.`
    );
  }
  if (deps.length === 0) {
    risks.push('No @modelcontextprotocol/sdk dependency declared; nothing to upgrade here.');
  }
  if (deps.length > 0 && !worstBelow && (hasEventStore || hasCreateApp)) {
    risks.push(
      `Pin is already >= ${TARGET_VERSION} but old-pattern code is still present.`
    );
  }

  return {
    repo: abs,
    packageJson: Boolean(pkg),
    sdk: {
      declared: deps.length > 0,
      specs: deps.map((d) => `${d.section}: ${d.spec}`),
      pinned: pinned.length === 1 ? pinned[0] : pinned,
      belowTarget: worstBelow,
      target: TARGET_VERSION,
    },
    scannedSourceFiles: sourceFiles,
    findings,
    counts: {
      EventStore: findings.filter((f) => f.kind === 'EventStore').length,
      createMcpExpressApp: findings.filter((f) => f.kind === 'createMcpExpressApp').length,
    },
    risks,
  };
}

export function scanRepos(roots) {
  const repos = roots.map(scanRepo);
  return {
    target: TARGET_VERSION,
    generatedAt: new Date().toISOString(),
    repos,
    totals: {
      repos: repos.length,
      withSdk: repos.filter((r) => r.sdk.declared).length,
      belowTarget: repos.filter((r) => r.sdk.belowTarget).length,
      eventStore: repos.reduce((n, r) => n + r.counts.EventStore, 0),
      createMcpExpressApp: repos.reduce((n, r) => n + r.counts.createMcpExpressApp, 0),
    },
  };
}

// Collect the CI-blocking violations for a multi-repo report. A repository that
// does not declare the SDK is ignored entirely: the guard only applies to repos
// that opted into @modelcontextprotocol/sdk. A repo fails when its pin predates
// TARGET_VERSION or it still carries a copied EventStore implementation.
export function ciViolations(report) {
  const violations = [];
  for (const repo of report.repos) {
    if (!repo.sdk.declared) continue;
    if (repo.sdk.belowTarget) {
      const pinned = Array.isArray(repo.sdk.pinned)
        ? repo.sdk.pinned.join(', ')
        : repo.sdk.pinned;
      violations.push(
        `${repo.repo}: @modelcontextprotocol/sdk ${pinned} is below ${TARGET_VERSION}`
      );
    }
    const stores = repo.findings.filter((f) => f.kind === 'EventStore');
    if (stores.length > 0) {
      const first = stores[0];
      violations.push(
        `${repo.repo}: ${stores.length} EventStore reference(s), first at ${first.file}:${first.line}`
      );
    }
  }
  return violations;
}

function main(argv) {
  const ci = argv.includes('--ci') || argv.includes('--fail');
  const roots = argv.filter((arg) => !arg.startsWith('--'));
  const report = scanRepos(roots.length > 0 ? roots : [process.cwd()]);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!ci) return;
  const violations = ciViolations(report);
  for (const violation of violations) {
    process.stderr.write(`mcp-sdk-guard: ${violation}\n`);
  }
  if (violations.length > 0) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2));
}
