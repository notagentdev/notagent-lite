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
		env: { BPI_AGENT_DIR: join(cwd, "agent") },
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
