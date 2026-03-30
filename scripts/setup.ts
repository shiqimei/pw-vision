#!/usr/bin/env bun
/**
 * Creates a timestamped session folder with all required subdirectories.
 * Each test run is isolated in its own session folder.
 *
 * Usage: bun setup.ts [--name <label>] [--base <dir>]
 *   --name   Optional human-readable label (e.g., "login-tests")
 *   --base   Base directory for sessions (default: test-reports)
 *
 * Output (stdout): absolute path to the created session folder
 *
 * Session folder structure:
 *   test-reports/<YYYYMMDD-HHMMSS>[-<name>]/
 *     session.json       # metadata (timestamp, name, etc.)
 *     screenshots/       # step and test-point screenshots
 *     flows/             # saved flow JSON + .ts scripts
 *     targets/           # copied requirements/spec files
 */
import { parseArgs } from "util";
import { mkdirSync, writeFileSync, copyFileSync, existsSync, readdirSync, statSync } from "fs";
import { join, resolve, basename } from "path";
import { execSync } from "child_process";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    name: { type: "string", default: "" },
    base: { type: "string", default: "test-reports" },
    requirements: { type: "string", default: "" },
  },
});

// Generate session folder name: YYYYMMDD-HHMMSS[-name]
const now = new Date();
const ts = [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, "0"),
  String(now.getDate()).padStart(2, "0"),
  "-",
  String(now.getHours()).padStart(2, "0"),
  String(now.getMinutes()).padStart(2, "0"),
  String(now.getSeconds()).padStart(2, "0"),
].join("");

const folderName = values.name ? `${ts}-${values.name}` : ts;
const sessionDir = resolve(values.base!, folderName);

// Create all subdirectories
const subdirs = ["screenshots", "flows", "targets"];
for (const sub of subdirs) {
  mkdirSync(join(sessionDir, sub), { recursive: true });
}

// Write session metadata
const sessionMeta = {
  name: values.name || folderName,
  timestamp: now.toISOString(),
  folder: sessionDir,
};
writeFileSync(join(sessionDir, "session.json"), JSON.stringify(sessionMeta, null, 2));

// Copy requirements/spec files into targets/ if provided
if (values.requirements) {
  const reqPath = resolve(values.requirements);
  if (existsSync(reqPath)) {
    const targetsDir = join(sessionDir, "targets");
    const stat = statSync(reqPath);
    if (stat.isDirectory()) {
      // Copy all files from the requirements directory
      for (const file of readdirSync(reqPath)) {
        const src = join(reqPath, file);
        if (statSync(src).isFile()) {
          copyFileSync(src, join(targetsDir, file));
        }
      }
    } else {
      // Single file
      copyFileSync(reqPath, join(targetsDir, basename(reqPath)));
    }
  }
}

// Verify bun is available
try {
  execSync("bun --version", { stdio: "ignore" });
} catch {
  console.error("bun not found. Install: https://bun.sh");
  process.exit(1);
}

// Print session dir path (captured by the agent)
console.log(sessionDir);
