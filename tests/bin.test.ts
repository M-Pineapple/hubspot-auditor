import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isExamplesOutputPath } from "../src/cli-args.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function run(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, ["dist/main.js", ...args], {
    cwd: root,
    encoding: "utf8",
    env,
  });
}

test("the compiled command runs the demo audit without --experimental-strip-types", () => {
  const result = run(["--demo", "--summary"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"fictional": true/);
  assert.match(result.stdout, /"score":/);
});

test("the compiled command prints help and version", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Read-only HubSpot portal audit/);
  const printed = run(["--version"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /^1\.\d+\.\d+\n$/);
});

test("compiled output does not use --experimental-strip-types", () => {
  const main = readFileSync(new URL("../dist/main.js", import.meta.url), "utf8");
  assert.equal(main.includes("--experimental-strip-types"), false);
});

test("CLI examples guard matches cross-platform separators and mixed case", () => {
  for (const blocked of [
    "examples",
    "./examples",
    "Examples/out",
    "foo/EXAMPLES/bar",
    "examples\\out",
    "C:\\repo\\Examples\\sub",
  ]) {
    assert.equal(isExamplesOutputPath(blocked), true, blocked);
  }
  for (const allowed of ["reports", "my-examples", "reports/example-data", "C:\\repo\\reports"]) {
    assert.equal(isExamplesOutputPath(allowed), false, allowed);
  }
  for (const outPath of ["Examples/live", "foo\\Examples\\out"]) {
    const result = run(["--out", outPath], { ...process.env, HUBSPOT_ACCESS_TOKEN: "pat-fixture-token" });
    assert.equal(result.status, 1, outPath);
    assert.match(result.stderr, /Refusing to write a live report into examples\//, outPath);
  }
});
