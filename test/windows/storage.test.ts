import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { FileCredentialStore, getAgentPaths, SettingsManager } from "../../src/config/index.ts";
import { SessionBusyError, SessionManager } from "../../src/session/index.ts";
import {
	createEditToolDefinition,
	createMutationCoordinator,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "../../src/tools/index.ts";
import { windowsOnly } from "../platform.ts";
import { user } from "../session/fixtures.ts";
import { platformWorkspace } from "./workspace.ts";

windowsOnly("requires Windows").suite("Windows file tools and persistent storage", () => {
	const workspace = platformWorkspace();

	test("writes, edits and reads a drive-letter path with backslashes and spaces", async () => {
		const directory = workspace();
		const path = join(directory, "notes folder", "a file.txt");
		expect(path).toMatch(/^[A-Z]:\\.*\\notes folder\\a file\.txt$/i);
		await createWriteToolDefinition(directory).execute("write", { path, content: "first\nsecond\n" });
		await createEditToolDefinition(directory).execute("edit", {
			path,
			edits: [{ oldText: "second", newText: "replacement" }],
		});
		const result = await createReadToolDefinition(directory).execute("read", { path: "notes folder\\a file.txt" });
		expect(result.structuredContent).toBe("first\nreplacement\n");
		expect(await readFile(path, "utf8")).toBe("first\nreplacement\n");
	});

	test("serializes mutations to case variants of a path that does not exist yet", async () => {
		const path = join(workspace(), "New File.txt");
		const alias = join(workspace(), "new file.TXT");
		const { local } = createMutationCoordinator();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const first = local(path, async () => {
			started.resolve();
			await release.promise;
		});
		await started.promise;
		// Cancellation can finish a queued mutation while the first still owns the lane.
		const controller = new AbortController();
		const second = local(alias, async () => "entered before release", controller.signal);
		try {
			await expect(Promise.race([second, new Promise((resolve) => setTimeout(resolve, 150, "queued"))])).resolves.toBe(
				"queued",
			);
			controller.abort();
			await expect(second).rejects.toThrow("Operation aborted");
		} finally {
			release.resolve();
			await Promise.allSettled([first, second]);
		}
		await expect(local(alias, async () => "lane released")).resolves.toBe("lane released");
	});

	test("appends to a journal, refuses a second writer, and reopens after close", async () => {
		const directory = workspace();
		const first = SessionManager.create(directory, join(directory, "session journals"));
		const path = first.getSessionFile();
		try {
			if (!path) throw new Error("Expected a file-backed session journal");
			await first.appendMessage(user("Windows journal entry"));
			await first.appendCustomEntry("windows", { sequence: 2 });
			await expect(SessionManager.open(path)).rejects.toMatchObject({ name: SessionBusyError.name, path });
		} finally {
			await first.close();
		}
		const reopened = await SessionManager.open(path);
		try {
			expect(reopened.getEntries()).toMatchObject([
				{ type: "message", message: user("Windows journal entry") },
				{ type: "custom", customType: "windows", data: { sequence: 2 } },
			]);
		} finally {
			await reopened.close();
		}
	});

	test("preserves settings when a reader blocks replacement and saves after close", async () => {
		const directory = workspace();
		const agentDir = join(directory, "agent");
		const settings = await SettingsManager.create(directory, agentDir);
		settings.setTheme("dark");
		await settings.flush();
		const handle = await open(getAgentPaths(agentDir).settings, "r");
		try {
			settings.setTheme("light");
			// Node uses MoveFileExW, which cannot replace this open destination.
			await expect(settings.flush()).rejects.toMatchObject({ cause: { code: "EPERM" } });
			expect((await SettingsManager.create(directory, agentDir)).getTheme()).toBe("dark");
			expect(JSON.parse(await handle.readFile("utf8"))).toMatchObject({ theme: "dark" });
		} finally {
			await handle.close();
		}
		settings.setTheme("light");
		await settings.flush();
		expect((await SettingsManager.create(directory, agentDir)).getTheme()).toBe("light");
	});

	test("preserves credentials when a reader blocks replacement and saves after close", async () => {
		const agentDir = join(workspace(), "agent");
		const auth = new FileCredentialStore(agentDir);
		const oldKey = { type: "api_key", key: "old-test-key" } as const;
		const newKey = { type: "api_key", key: "new-test-key" } as const;
		await auth.modify("fixture", async () => oldKey);
		const handle = await open(getAgentPaths(agentDir).auth, "r");
		try {
			// A blocked rename must allow a subsequent retry without damaging the old credentials.
			await expect(auth.modify("fixture", async () => newKey)).rejects.toMatchObject({ code: "EPERM" });
			await expect(new FileCredentialStore(agentDir).read("fixture")).resolves.toEqual(oldKey);
			expect(JSON.parse(await handle.readFile("utf8"))).toMatchObject({ fixture: oldKey });
		} finally {
			await handle.close();
		}
		await auth.modify("fixture", async () => newKey);
		await expect(new FileCredentialStore(agentDir).read("fixture")).resolves.toEqual(newKey);
	});
});
