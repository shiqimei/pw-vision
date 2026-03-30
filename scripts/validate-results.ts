#!/usr/bin/env bun
/**
 * validate-results.ts — pre-report integrity checker for results.jsonl
 *
 * Enforces C16: every FAIL or ERROR result must have at least one screenshot,
 * and every declared screenshot file must exist on disk.
 *
 * Usage:
 *   bun validate-results.ts <results.jsonl> [--screenshots-dir <dir>]
 *
 * Exits 0 if clean, 1 if violations found.
 * Prints a summary table to stdout.
 */

import { existsSync, readFileSync } from "fs";
import { join, dirname, resolve } from "path";

const args = process.argv.slice(2);
if (!args[0]) {
  console.error("Usage: bun validate-results.ts <results.jsonl> [--screenshots-dir <dir>]");
  process.exit(1);
}

const resultsFile = resolve(args[0]);
if (!existsSync(resultsFile)) {
  console.error(`File not found: ${resultsFile}`);
  process.exit(1);
}

// --screenshots-dir overrides where screenshot files are looked up.
// Defaults to the same directory as the results file.
const sdirIdx = args.indexOf("--screenshots-dir");
const screenshotsDir = sdirIdx !== -1 ? resolve(args[sdirIdx + 1]) : dirname(resultsFile);

// ── parse results.jsonl ──────────────────────────────────────────────────────
interface TestResult {
  id: string;
  scenarioId?: string;
  status: string;
  screenshots?: string[];
  [key: string]: unknown;
}

const lines = readFileSync(resultsFile, "utf-8")
  .split("\n")
  .map(l => l.trim())
  .filter(Boolean);

// Line 0 is metadata (report header), skip it
const results: TestResult[] = [];
for (let i = 1; i < lines.length; i++) {
  try {
    results.push(JSON.parse(lines[i]) as TestResult);
  } catch {
    console.warn(`  [WARN] Could not parse line ${i + 1}: ${lines[i].slice(0, 80)}`);
  }
}

// ── validate ─────────────────────────────────────────────────────────────────
interface Violation {
  id: string;
  status: string;
  issue: string;
}

const violations: Violation[] = [];

for (const r of results) {
  const status = (r.status || "").toUpperCase();
  const isFail = status === "FAIL" || status === "ERROR";

  // C16a: FAIL/ERROR must declare at least one screenshot
  if (isFail && (!r.screenshots || r.screenshots.length === 0)) {
    violations.push({
      id: r.id,
      status: r.status,
      issue: "C16 violation: FAIL/ERROR with no screenshots declared",
    });
    continue;
  }

  // C16b: every declared screenshot file must exist on disk
  for (const shot of r.screenshots ?? []) {
    // Screenshot can be an absolute path or a filename relative to screenshotsDir
    const fullPath = shot.startsWith("/") ? shot : join(screenshotsDir, shot);
    if (!existsSync(fullPath)) {
      violations.push({
        id: r.id,
        status: r.status,
        issue: `Screenshot file not found: ${fullPath}`,
      });
    }
  }
}

// ── report ────────────────────────────────────────────────────────────────────
const total = results.length;
const failCount = results.filter(r => ["FAIL", "ERROR"].includes((r.status || "").toUpperCase())).length;
const passCount = results.filter(r => (r.status || "").toUpperCase() === "PASS").length;

console.log(`\nvalidate-results  ${resultsFile}`);
console.log(`${"─".repeat(60)}`);
console.log(`  Total results : ${total}`);
console.log(`  PASS          : ${passCount}`);
console.log(`  FAIL/ERROR    : ${failCount}`);
console.log(`  Violations    : ${violations.length}`);
console.log(`${"─".repeat(60)}`);

if (violations.length === 0) {
  console.log("  All results are valid. No C16 violations found.\n");
  process.exit(0);
} else {
  console.log("");
  for (const v of violations) {
    console.log(`  [${v.status.padEnd(5)}] ${v.id}`);
    console.log(`           ${v.issue}`);
  }
  console.log(`\n  Fix the ${violations.length} violation(s) above before generating the report.\n`);
  process.exit(1);
}
