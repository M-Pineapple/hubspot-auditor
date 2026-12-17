#!/usr/bin/env node
import { usage } from "./help.ts";
import { version } from "./version.ts";

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

if (args.length > 0) {
  await import("./cli.ts");
} else {
  await import("./server.ts");
}
