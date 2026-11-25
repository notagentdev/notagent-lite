import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ConfigValueResolver } from "../../src/config/index.ts";

let dir: string;
const windows = process.platform === "win32";

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bpi-value-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("resolves env references, templates, and escapes using the current environment", async () => {
	const env = { KEY: "base" };
	const resolver = new ConfigValueResolver({ cwd: dir, env });
	expect(await resolver.resolve("$KEY")).toBe("base");
	expect(await resolver.resolve(`Bearer \${KEY} $$ $!`)).toBe("Bearer base $ !");
	expect(await resolver.resolve("$KEY", undefined, { KEY: "overridden" })).toBe("overridden");
	expect(await resolver.resolve("$MISSING")).toBeUndefined();
	expect(await resolver.resolve("literal")).toBe("literal");
	env.KEY = "rotated";
	expect(await resolver.resolve("$KEY")).toBe("rotated");
});

it("runs helpers in the specified directory and caches their output until invalidated", async () => {
	const path = join(dir, "token.txt");
	const command = windows ? "!Get-Content token.txt" : "!cat token.txt";
	const resolver = new ConfigValueResolver({ cwd: dir });
	await writeFile(path, " first\n");
	expect(await Promise.all([resolver.resolve(command), resolver.resolve(command)])).toEqual(["first", "first"]);
	await writeFile(path, "second");
	expect(await resolver.resolve(command)).toBe("first");
	resolver.invalidate(command);
	expect(await resolver.resolve(command)).toBe("second");
	await writeFile(path, "third");
	resolver.invalidate();
	expect(await resolver.resolve(command)).toBe("third");
});

it("enforces helper deadlines and discards output from unsuccessful helpers", async () => {
	const slow = windows ? "!Start-Sleep -Seconds 8; Write-Output late" : "!sleep 8; printf late";
	const failed = windows ? "!Write-Output rejected; exit 7" : "!printf rejected; exit 7";
	const resolver = new ConfigValueResolver({ cwd: dir });
	await expect(resolver.resolve(failed)).rejects.toThrow(/^Configured credential helper failed \(exit 7\)$/);
	const bounded = new ConfigValueResolver({ cwd: dir, timeoutMs: 150 });
	await expect(bounded.resolve(slow)).rejects.toThrow(/^Configured credential helper failed \(timeout\)$/);
});

it("lets a cancelled caller leave a shared helper running for another caller", async () => {
	const command = windows ? "!Start-Sleep -Milliseconds 200; Write-Output shared" : "!sleep 0.2; printf shared";
	const resolver = new ConfigValueResolver({ cwd: dir });
	const controller = new AbortController();
	const cancelled = resolver.resolve(command, controller.signal);
	const active = resolver.resolve(command);
	controller.abort();
	await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
	await expect(active).resolves.toBe("shared");
});
