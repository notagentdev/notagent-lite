import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const role = process.argv[2];
if (role === "tree-root" || role === "tree-child" || role === "pipe-root") {
	const next = role === "tree-root" ? "tree-child" : "leaf";
	const child = spawn(process.execPath, [fileURLToPath(import.meta.url), next], {
		// libuv kills non-detached children when their Windows Node parent exits.
		detached: role === "pipe-root",
		stdio: ["ignore", "inherit", "inherit"],
		windowsHide: true,
	});
	child.once("spawn", () => console.log(`${next}:${child.pid}`));
	if (role === "pipe-root") child.unref();
}
if (role !== "pipe-root") {
	// A ceiling also stops leaked fixtures after a failed test or runner shutdown.
	setTimeout(() => process.exit(0), 30_000);
}
