#!/usr/bin/env node
import { useOwnSignInPage } from "./branding/index.ts";

// Before the provider layer is loaded, which the rest of the program does.
useOwnSignInPage();
const { errorMessage, runEntry } = await import("./cli/index.ts");

try {
	const code = await runEntry(import.meta.url, process.argv.slice(2));
	process.exitCode = code;
	if (code === 129 || code === 130 || code === 143 || code === 149) process.exit(code);
} catch (error) {
	process.stderr.write(`notagent-lite: ${errorMessage(error)}\n`);
	process.exitCode = 1;
}
