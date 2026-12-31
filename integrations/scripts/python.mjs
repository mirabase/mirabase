#!/usr/bin/env node
// Runs the Python integrations' tests or linters, each package in its own uv environment (Python 3.13, the newest
// every framework here supports; CrewAI needs < 3.14).
//
//   node integrations/scripts/python.mjs test|lint [package ...]
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The Hermes tests run against this release of Hermes Agent, which uv adds for the test run only. mirabase-hermes does
// not depend on it: in a pyproject.toml, uv.lock or requirements file, GitHub would count it and the versions it pins
// as dependencies of this repository, with their security alerts. Dependabot does not see it here: raise it by hand.
const HERMES_AGENT = "hermes-agent==0.19.0";
const testExtras = { hermes: ["--with", HERMES_AGENT] };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../python");
const [command = "test", ...only] = process.argv.slice(2);
const packages = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
  .map((entry) => entry.name)
  .filter((name) => only.length === 0 || only.includes(name));

const steps = {
  test: (name) => [["run", "--python", "3.13", ...(testExtras[name] ?? []), "pytest", "-q"]],
  lint: () => [
    ["run", "--python", "3.13", "ruff", "check", "."],
    ["run", "--python", "3.13", "ruff", "format", "--check", "."],
  ],
}[command];
if (steps === undefined) throw new Error(`unknown command ${command}: use test or lint`);

let failed = 0;
for (const name of packages) {
  for (const args of steps(name)) {
    console.log(`\n== ${name}: uv ${args.join(" ")}`);
    try {
      execFileSync("uv", args, { cwd: join(root, name), stdio: "inherit" });
    } catch {
      failed += 1;
    }
  }
}
process.exit(failed === 0 ? 0 : 1);
