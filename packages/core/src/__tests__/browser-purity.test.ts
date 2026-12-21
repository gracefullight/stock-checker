import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard: the browser entry (src/browser.ts) must stay free of I/O modules —
 * pino, yahoo-finance2, axios, node:fs, DataLoader — across its whole static
 * import graph, or the Web Worker bundle breaks.
 */
const SRC = path.resolve(__dirname, '..');
const BANNED = [
  'pino',
  'yahoo-finance2',
  'axios',
  'node:fs',
  "'fs'",
  'node:child_process',
  'data-loader',
  'data-fetcher',
];

function resolveImport(spec: string, fromFile: string): string | null {
  let rel: string;
  if (spec.startsWith('@/')) rel = path.join(SRC, spec.slice(2));
  else if (spec.startsWith('.')) rel = path.resolve(path.dirname(fromFile), spec);
  else return null; // bare package import — checked against BANNED directly
  for (const candidate of [`${rel}.ts`, path.join(rel, 'index.ts')]) {
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return null;
}

interface BannedImport {
  entry: string;
  spec: string;
}

function collectGraph(
  entry: string,
  seen = new Set<string>(),
  bannedImports: BannedImport[] = []
): { files: Set<string>; bannedImports: BannedImport[] } {
  const graph = { files: seen, bannedImports };
  if (seen.has(entry)) return graph;
  seen.add(entry);
  const text = readFileSync(entry, 'utf-8');
  // Statement-wise scan (imports span multiple lines). Runtime imports only:
  // `import type` / `export type` statements are erased by the bundler.
  // Strip block comments first so a doc comment cannot hide the import after it.
  const statements = text.replace(/\/\*[\s\S]*?\*\//g, '').split(';');
  const specs: string[] = [];
  for (const stmt of statements) {
    const trimmed = stmt.trim();
    if (!/^(?:import|export)\b/.test(trimmed)) continue;
    if (/^(?:import|export)\s+type\b/.test(trimmed)) continue;
    const m = trimmed.match(/from\s+['"]([^'"]+)['"]\s*$/);
    if (m) specs.push(m[1]);
  }
  for (const spec of specs) {
    if (BANNED.some((banned) => spec.includes(banned.replaceAll("'", '')))) {
      bannedImports.push({ entry: path.relative(SRC, entry), spec });
    }
    const resolved = resolveImport(spec, entry);
    if (resolved) collectGraph(resolved, seen, bannedImports);
  }
  return graph;
}

describe('browser entry purity', () => {
  it('has no I/O modules in the static import graph of src/browser.ts', () => {
    const { files, bannedImports } = collectGraph(path.join(SRC, 'browser.ts'));
    expect(bannedImports).toEqual([]);
    expect(files.size).toBeGreaterThan(5);
    for (const file of files) {
      const code = readFileSync(file, 'utf-8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      for (const banned of ["'pino'", "'yahoo-finance2'", "'axios'", "'node:fs'"]) {
        expect(code, `${file} references banned ${banned}`).not.toContain(banned);
      }
    }
  });
});
