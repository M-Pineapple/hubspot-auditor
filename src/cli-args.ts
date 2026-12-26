import { lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface ParsedCliArgs {
  help: boolean;
  version: boolean;
  demo: boolean;
  summary: boolean;
  out?: string;
  site?: string;
  at?: string;
  baseline?: string;
  failOn?: string;
}

const BOOLEAN_FLAGS = new Set(["--demo", "--summary", "--help", "-h", "--version", "-v"]);
const VALUE_FLAGS = new Set(["--out", "--site", "--at", "--baseline", "--fail-on"]);
const ALL_FLAGS = new Set([...BOOLEAN_FLAGS, ...VALUE_FLAGS]);

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    help: false,
    version: false,
    demo: false,
    summary: false,
  };
  const seenValues = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIndex = raw.indexOf("=");
    const flag = eqIndex === -1 ? raw : raw.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : raw.slice(eqIndex + 1);

    if (BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined) {
        throw new Error(`Flag ${flag} does not accept a value. Run --help for usage.`);
      }
      if (flag === "--help" || flag === "-h") result.help = true;
      else if (flag === "--version" || flag === "-v") result.version = true;
      else if (flag === "--demo") result.demo = true;
      else if (flag === "--summary") result.summary = true;
      continue;
    }

    if (VALUE_FLAGS.has(flag)) {
      if (seenValues.has(flag)) {
        throw new Error(`Duplicate flag: ${flag}.`);
      }
      seenValues.add(flag);

      let value: string;
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) {
          throw new Error(`Missing value for ${flag}.`);
        }
        value = inlineValue;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.length === 0 || ALL_FLAGS.has(next.split("=")[0] ?? next)) {
          throw new Error(`Missing value for ${flag}.`);
        }
        value = next;
        i += 1;
      }

      if (flag === "--out") result.out = value;
      else if (flag === "--site") result.site = value;
      else if (flag === "--at") result.at = value;
      else if (flag === "--baseline") result.baseline = value;
      else if (flag === "--fail-on") result.failOn = value;
      continue;
    }

    if (raw.startsWith("-")) {
      throw new Error(`Unknown option: ${raw}. Run --help for usage.`);
    }
    throw new Error(`Unexpected argument: ${raw}. Run --help for usage.`);
  }

  return result;
}

const LIVE_REPORT_FILES = ["report.md", "report.json", "report.pdf"] as const;
const MAX_SYMLINK_DEPTH = 40;

export function isExamplesOutputPath(outPath: string): boolean {
  return outPath.split(/[\\/]/).some((segment) => segment.toLowerCase() === "examples");
}

/**
 * Resolve the real filesystem path for an output directory or file that may not
 * exist yet or may traverse a symlink, including a dangling symlink.
 */
export function resolveOutputRealPath(targetPath: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Refusing output path with too many symlinks: ${targetPath}`);
  }
  const absolute = resolve(targetPath);
  const tail: string[] = [];
  let current = absolute;

  while (true) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(current);
        if (parent === current) {
          return join(current, ...tail.reverse());
        }
        tail.push(basename(current));
        current = parent;
        continue;
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      try {
        const real = realpathSync(current);
        return tail.length > 0 ? join(real, ...tail.reverse()) : real;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          const linkTarget = readlinkSync(current);
          const nextTarget = resolve(dirname(current), linkTarget);
          const resolvedLink = resolveOutputRealPath(nextTarget, depth + 1);
          return tail.length > 0 ? join(resolvedLink, ...tail.reverse()) : resolvedLink;
        }
        throw error;
      }
    }

    const real = realpathSync(current);
    return tail.length > 0 ? join(real, ...tail.reverse()) : real;
  }
}

export function isExamplesResolvedPath(targetPath: string): boolean {
  if (isExamplesOutputPath(targetPath)) return true;
  return isExamplesOutputPath(resolveOutputRealPath(targetPath));
}

export function assertSafeLiveOutputPath(targetPath: string): void {
  if (isExamplesResolvedPath(targetPath)) {
    throw new Error("Refusing to write a live report into examples/.");
  }
}

export function assertSafeLiveOutputDir(outDir: string): void {
  assertSafeLiveOutputPath(outDir);
  for (const name of LIVE_REPORT_FILES) {
    assertSafeLiveOutputPath(join(outDir, name));
  }
}

export function writeCliOutputs(
  outDir: string,
  fictional: boolean,
  files: { name: string; content: string | Buffer }[],
): void {
  if (!fictional) {
    assertSafeLiveOutputPath(outDir);
    for (const file of files) {
      assertSafeLiveOutputPath(join(outDir, file.name));
    }
  }
  mkdirSync(outDir, { recursive: true });
  const realOutDir = realpathSync(outDir);
  if (!fictional) {
    assertSafeLiveOutputPath(realOutDir);
  }
  for (const file of files) {
    const target = join(realOutDir, file.name);
    if (!fictional) {
      assertSafeLiveOutputPath(target);
    }
    writeFileSync(target, file.content);
  }
}
