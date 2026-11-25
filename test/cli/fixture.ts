import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { type FauxModelDefinition, type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach } from "vitest";
import { type MainOptions, main } from "../../src/cli/main.ts";

const roots = new Set<string>();
afterEach(async () => {
	await Promise.all([...roots].map((root) => rm(root, { force: true, recursive: true })));
	roots.clear();
});

export function capture(delay = 0) {
	const chunks: Buffer[] = [];
	const stream = new Writable({
		write(chunk: Buffer | string, encoding, callback) {
			const append = () => {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
				callback();
			};
			if (delay) setTimeout(append, delay);
			else append();
		},
	});
	return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

export async function fixture(responses: FauxResponseStep[] = [], models?: FauxModelDefinition[]) {
	const cwd = await mkdtemp(join(tmpdir(), "bpi-cli-"));
	roots.add(cwd);
	const agentDir = join(cwd, "agent");
	const faux = fauxProvider({ provider: "cli-test", models });
	faux.setResponses(responses);
	const baseArgs = ["--provider", faux.provider.id, "--model", faux.getModel().id];
	const providerFactories = { [faux.provider.id]: () => faux.provider };
	function run(args: string[], options: MainOptions = {}, stdoutDelay = 0) {
		const stdout = capture(stdoutDelay);
		const stderr = capture();
		const signals = new EventEmitter();
		const done = main(args, {
			cwd,
			agentDir,
			stdin: Readable.from([]),
			stdout: stdout.stream,
			stderr: stderr.stream,
			signals: {
				on(event, listener) {
					signals.on(event, listener);
					return process;
				},
				off(event, listener) {
					signals.off(event, listener);
					return process;
				},
			},
			modelOptions: { providerFactories },
			...options,
		});
		return { done, stdout, stderr, signals };
	}
	return { cwd, agentDir, faux, baseArgs, run };
}

export function piped() {
	return new PassThrough();
}
