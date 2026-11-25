import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { RpcClient } from "../../../src/modes/rpc/index.ts";
import { temporaryDirectory } from "./fixture.ts";

it("uses the typed client with the real CLI and a faux provider extension", async () => {
	const cwd = await temporaryDirectory();
	const path = fileURLToPath(new URL("./faux-extension.ts", import.meta.url));
	const client = new RpcClient({
		provider: "rpc-e2e",
		model: "test-model",
		cwd,
		env: { NOTAGENT_LITE_AGENT_DIR: join(cwd, "agent") },
		args: ["--offline", "--no-session", "--no-tools", "--extension", path, "--api-key", "faux"],
	});
	const notification = Promise.withResolvers<string>();
	const unsubscribe = client.onExtensionEvent((event) => {
		if (event.type === "extension_error") {
			notification.reject(new Error(event.error));
		} else if (event.method === "confirm") {
			void client
				.replyToUi({ type: "extension_ui_response", id: event.id, confirmed: true })
				.catch(notification.reject);
		} else if (event.method === "notify") {
			notification.resolve(event.message);
		}
	});
	try {
		await client.start();
		const [state, commands, startupNotice] = await Promise.all([
			client.getState(),
			client.getCommands(),
			notification.promise,
		]);
		expect(startupNotice).toBe("started");
		expect(state.model).toMatchObject({ provider: "rpc-e2e", id: "test-model" });
		expect(commands).toContainEqual(expect.objectContaining({ name: "handled", source: "extension" }));
		const events = await client.promptAndWait("Hello from the client");
		expect(events[0]).toMatchObject({ type: "agent_start" });
		expect(events.at(-1)).toEqual({ type: "agent_settled", aborted: false });
		expect(await client.getLastAssistantText()).toBe("answer from the faux provider");
		expect(client.getStderr()).toContain("extension startup: startup");
		expect(await client.promptAndWait("/handled local response")).toEqual([]);
		await expect(client.setSessionName(" ")).rejects.toThrow("Session name cannot be empty");
	} finally {
		unsubscribe();
		await client.stop();
	}
});

it("reports a subprocess spawn failure to the caller", async () => {
	const cwd = await temporaryDirectory();
	const client = new RpcClient({ cwd: join(cwd, "missing") });
	await expect(client.start()).rejects.toMatchObject({ code: "ENOENT" });
	await expect(client.stop()).resolves.toBeUndefined();
});

it.each([
	["missing success data", { type: "response", command: "set_model", success: true }],
	["mistyped success data", { type: "response", command: "set_model", success: true, data: { provider: 123 } }],
	["unknown event", { type: "unknown" }],
	["malformed known event", { type: "queue_update", steering: [123], followUp: [] }],
])("rejects an alternate server's %s before it can resolve a typed call or notify listeners", async (name, record) => {
	const cwd = await temporaryDirectory();
	const cliPath = join(cwd, "bad-server.mjs");
	await writeFile(
		cliPath,
		`import { createInterface } from "node:readline";
		const input = createInterface({ input: process.stdin });
		input.on("line", (line) => {
			const { id } = JSON.parse(line);
			const record = ${JSON.stringify(record)};
			process.stdout.write(JSON.stringify({ ...record, id }) + "\\n");
			if (record.type !== "response") {
				process.stdout.write(JSON.stringify({ type: "response", success: false, command: "set_model", error: "fallback", id }) + "\\n");
			}
		});`,
	);
	const client = new RpcClient({ cliPath });
	const seen: unknown[] = [];
	client.onEvent((event) => seen.push(event));
	try {
		await client.start();
		await expect(client.setModel("provider", "model"), name).rejects.toThrow(
			/Invalid RPC (?:success data|output event)/,
		);
		expect(seen).toEqual([]);
	} finally {
		await client.stop();
	}
});
