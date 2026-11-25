import { writeSync } from "node:fs";
import { describe, test } from "vitest";

function platformGuard(enabled: boolean, reason: string, available = true) {
	// The default Vitest reporter gives skip counts but omits collection-time skip reasons.
	if (!enabled) writeSync(1, `Skipping tests: ${reason}\n`);
	return {
		test: test.skipIf(!enabled || !available),
		suite: describe.runIf(enabled && available),
	};
}

export function posixOnly(reason: string, available = true) {
	return platformGuard(process.platform !== "win32", reason, available);
}

export function windowsOnly(reason: string) {
	return platformGuard(process.platform === "win32", reason);
}
