import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const [role, ...args] = process.argv.slice(2);
if (role === "lingering") {
	// A server that ignores EOF on stdin but ends on SIGTERM, as many MCP servers do.
	console.log(`lingering:${process.pid}`);
	setTimeout(() => process.exit(0), 15_000);
} else if (role === "echo" || role === "flood") {
	if (role === "echo") process.stderr.write("diagnostic\n");
	else process.stderr.write(Buffer.alloc(2 * 1024 * 1024, 0x61), () => console.log("flushed"));

	const lines = createInterface({ input: process.stdin });
	lines.on("line", (line) => {
		const payload = line === "args" ? args : { line, cwd: process.cwd(), env: process.env.STDIO_FIXTURE_ENV ?? null };
		console.log(JSON.stringify(payload));
	});
	lines.on("close", () => {
		process.exitCode = 7;
	});
} else {
	const exitsEarly = role === "orphan" || role === "controlled-orphan" || role === "redirected";
	if (role === "tree" || exitsEarly || role === "branch") {
		const next = role === "branch" ? "leaf" : "branch";
		const child = spawn(process.execPath, [fileURLToPath(import.meta.url), next], {
			// Keep the orphan alive after Windows Node closes its child job on exit.
			detached: exitsEarly && process.platform === "win32",
			stdio: role === "redirected" ? "ignore" : ["ignore", "inherit", "inherit"],
			windowsHide: true,
		});
		if (role === "redirected") child.once("spawn", () => console.log(`branch:${child.pid}`));
		if (exitsEarly) child.unref();
	}
	if (role === "controlled-orphan") process.stdin.once("data", () => process.exit(0));
	if (!exitsEarly) {
		process.on("SIGTERM", () => {});
		console.log(`${role}:${process.pid}`);
		// Limit the lifetime even if a test fails before it can clean up.
		setTimeout(() => process.exit(0), 15_000);
	}
}
