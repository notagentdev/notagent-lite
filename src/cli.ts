#!/usr/bin/env node
import { runEntry } from "./cli/entry.ts";
import { errorMessage } from "./cli/main.ts";

try {
	const code = await runEntry(import.meta.url, process.argv.slice(2));
	process.exitCode = code;
	if (code === 129 || code === 130 || code === 143 || code === 149) process.exit(code);
} catch (error) {
	process.stderr.write(`bpi: ${errorMessage(error)}\n`);
	process.exitCode = 1;
}
