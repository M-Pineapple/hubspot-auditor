import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isExamplesOutputPath, writeCliOutputs } from "../src/cli-args.ts";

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

test("CLI examples guard blocks symlinked --out directories and symlinked output files pointing into examples/", () => {
  const scratch = mkdtempSync(join(tmpdir(), "hubspot-auditor-symlink-"));
  try {
    const fakeExamples = join(scratch, "examples");
    mkdirSync(fakeExamples, { recursive: true });
    const existingExampleFile = join(fakeExamples, "existing.json");
    writeFileSync(existingExampleFile, '{"sentinel":true}\n');

    const env = { ...process.env, HUBSPOT_ACCESS_TOKEN: "pat-fixture-token", HUBSPOT_AUDITOR_DOH: "0" };

    // Symlinked --out directory pointing directly into examples/
    const outLink = join(scratch, "safe-out-link");
    symlinkSync(fakeExamples, outLink);
    const dirResult = run(["--out", outLink], env);
    assert.equal(dirResult.status, 1, dirResult.stderr);
    assert.match(dirResult.stderr, /Refusing to write a live report into examples\//);
    assert.equal(existsSync(join(fakeExamples, "report.md")), false);

    // Non-existent nested directory beneath a symlink into examples/
    const nestedOut = join(outLink, "nested");
    const nestedResult = run(["--out", nestedOut], env);
    assert.equal(nestedResult.status, 1, nestedResult.stderr);
    assert.match(nestedResult.stderr, /Refusing to write a live report into examples\//);
    assert.equal(existsSync(join(fakeExamples, "nested")), false);

    // Real --out directory containing a dangling symlink output file pointing into examples/
    const safeDirDangling = join(scratch, "safe-dir-dangling");
    mkdirSync(safeDirDangling, { recursive: true });
    symlinkSync(join(fakeExamples, "leaked.md"), join(safeDirDangling, "report.md"));
    const danglingResult = run(["--out", safeDirDangling], env);
    assert.equal(danglingResult.status, 1, danglingResult.stderr);
    assert.match(danglingResult.stderr, /Refusing to write a live report into examples\//);
    assert.equal(existsSync(join(fakeExamples, "leaked.md")), false);

    // Real --out directory containing a symlink output file pointing to an existing file in examples/
    const safeDirExisting = join(scratch, "safe-dir-existing");
    mkdirSync(safeDirExisting, { recursive: true });
    symlinkSync(existingExampleFile, join(safeDirExisting, "report.json"));
    const existingResult = run(["--out", safeDirExisting], env);
    assert.equal(existingResult.status, 1, existingResult.stderr);
    assert.match(existingResult.stderr, /Refusing to write a live report into examples\//);
    assert.equal(readFileSync(existingExampleFile, "utf8"), '{"sentinel":true}\n');

    // Direct writeCliOutputs refuses symlinked files into examples/ and allows normal non-examples output
    assert.throws(
      () =>
        writeCliOutputs(safeDirExisting, false, [
          { name: "report.md", content: "# live\n" },
          { name: "report.json", content: "{}\n" },
        ]),
      /Refusing to write a live report into examples\//,
    );
    assert.equal(existsSync(join(safeDirExisting, "report.md")), false);
    assert.equal(readFileSync(existingExampleFile, "utf8"), '{"sentinel":true}\n');

    const allowedOut = join(scratch, "safe-reports");
    writeCliOutputs(allowedOut, false, [{ name: "report.md", content: "# ok\n" }]);
    assert.equal(readFileSync(join(allowedOut, "report.md"), "utf8"), "# ok\n");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
