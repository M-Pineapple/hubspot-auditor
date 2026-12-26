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

export function isExamplesOutputPath(outPath: string): boolean {
  return outPath.split(/[\\/]/).some((segment) => segment.toLowerCase() === "examples");
}
