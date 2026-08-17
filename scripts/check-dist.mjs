#!/usr/bin/env node
/**
 * Guards the published surface. Runs after `tsup`, and fails the build.
 *
 * Two checks, both catching mistakes that are invisible until someone installs the
 * package:
 *
 * 1. **No provider SDK in the emitted types.** `wire.types.ts` borrows OpenAI's and
 *    Google's types through `import type`, which erases at compile time — but only
 *    as long as none of them reaches an exported signature. If one does, the
 *    `.d.ts` references `openai`, and every consumer suddenly needs it installed:
 *    a devDependency turned into a peer dependency by accident. TypeScript will not
 *    warn about this, and it does not show up until a fresh install elsewhere.
 *
 * 2. **Every `exports` path resolves.** A subpath pointing at a file tsup did not
 *    emit is a runtime failure for whoever imports it, and nothing else checks it.
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Packages that must never appear in the emitted types.
 *
 * `@google-cloud/storage` is here for a slightly different reason than the rest:
 * it is a real `optionalDependency`, not a devDependency, and it backs files on
 * Gemini Enterprise. Optional is the whole point — someone using Helix for OpenAI must not
 * have to install it — and a type of its leaking into a signature would quietly
 * make it required. `gemini-enterprise-files.ts` declares local structural types precisely
 * so that cannot happen.
 */
const FORBIDDEN = [
  'openai',
  '@google/genai',
  '@anthropic-ai/sdk',
  '@google-cloud/storage',
];

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const failures = [];

// ── 1. type leakage ──────────────────────────────────────────────────────────
const declarations = walk(join(root, 'dist')).filter((f) => f.endsWith('.d.ts'));

if (declarations.length === 0) {
  failures.push('No .d.ts files found in dist/ — did the build run?');
}

for (const file of declarations) {
  const source = readFileSync(file, 'utf8');
  for (const pkg of FORBIDDEN) {
    // Matches `from 'openai'`, `from "openai/resources/..."`, `import('openai')`.
    const pattern = new RegExp(`(from|import\\()\\s*['"]${pkg}(/|['"])`);
    if (pattern.test(source)) {
      failures.push(
        `${file.replace(root + '/', '')} references '${pkg}'. A provider SDK ` +
          `reached the public API, which makes it a peer dependency for every ` +
          `consumer. Annotate the offending export with a core/ type instead of ` +
          `letting inference leak the wire type outward.`,
      );
    }
  }
}

// ── 2. exports resolve ───────────────────────────────────────────────────────
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

for (const [subpath, conditions] of Object.entries(pkg.exports ?? {})) {
  for (const [condition, target] of Object.entries(conditions)) {
    if (!existsSync(join(root, target))) {
      failures.push(
        `exports["${subpath}"].${condition} points at ${target}, which was not emitted.`,
      );
    }
  }
}

// ── report ───────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error('\n✗ dist check failed:\n');
  for (const failure of failures) console.error(`  • ${failure}\n`);
  process.exit(1);
}

console.log(
  `✓ dist check passed: ${declarations.length} .d.ts files, no provider SDK ` +
    `leaked, all ${Object.keys(pkg.exports ?? {}).length} export paths resolve.`,
);
