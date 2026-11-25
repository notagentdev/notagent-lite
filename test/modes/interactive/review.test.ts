import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getKeybindings, Text } from "@better-pi/tui";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { prepareInitialMessage } from "../../../src/cli/initial-message.ts";
import { SettingsManager } from "../../../src/config/index.ts";
import { SessionRuntime } from "../../../src/core/index.ts";
import { ExtensionRunner, loadExtensions } from "../../../src/extensions/index.ts";
import { loadHooks } from "../../../src/hooks/index.ts";
import { keyText } from "../../../src/index.ts";
import { ModelRegistry, ModelRuntime } from "../../../src/models/index.ts";
import { ResourceLoader } from "../../../src/resources/index.ts";
import { SessionManager } from "../../../src/session/index.ts";
import { DARK_THEME } from "../../../src/ui/index.ts";
import { fixture, required } from "../../core/fixture.ts";
import { start } from "./harness.ts";

let stop: AbortController | undefined;
let closed: Promise<number> | undefined;
afterEach(async () => {
	stop?.abort();
	await closed;
	stop = undefined;
	closed = undefined;
});

async function launch(runtime: SessionRuntime, options: Parameters<typeof start>[1] = {}) {
	stop = new AbortController();
	const ui = await start(runtime, { signal: stop.signal, ...options });
	closed = ui.closed;
	return ui;
}

it.each(["built-in", "extension"] as const)(
	"Clears the old workspace draft, theme and chrome on %s resume",
	async (entryPoint) => {
		let target = "";
		const { runtime, cwd, faux } = await fixture([], {
			persist: true,
			extensions: [
				(pi) => {
					pi.registerCommand("old-chrome", {
						async handler(args, ctx) {
							expect(args).toBe("");
							ctx.ui.setStatus("old", "Old workspace status");
							ctx.ui.setHeader(() => new Text("Old workspace header"));
							ctx.ui.setTitle("Old workspace title");
						},
					});
					pi.registerCommand("other-workspace", {
						async handler(args, ctx) {
							expect(args).toBe("");
							ctx.ui.setEditorText("Draft placed by old extension");
							await ctx.switchSession(target);
						},
					});
				},
			],
			buildGeneration: async (session) => {
				faux.setResponses([fauxAssistantMessage("New workspace answer")]);
				const models = await ModelRuntime.create({ providerFactories: { [faux.provider.id]: () => faux.provider } });
				const loaded = await loadExtensions([], {
					cwd: session.getCwd(),
					codingAgentEntry: new URL("../../../src/index.ts", import.meta.url).pathname,
					inlineExtensions: [
						(pi) => {
							pi.on("session_start", ({ reason }, ctx) => {
								if (reason !== "resume") return;
								const selected = ctx.ui.setTheme("new-workspace-theme");
								ctx.ui.notify(selected.success ? "Resume chose the incoming file theme" : String(selected.error));
							});
						},
					],
				});
				return {
					extensions: new ExtensionRunner(
						loaded.extensions,
						loaded.runtime,
						session.getCwd(),
						session,
						new ModelRegistry(models),
					),
					models,
					settings: SettingsManager.inMemory({ theme: "new-workspace-theme" }),
					resources: new ResourceLoader({
						cwd: session.getCwd(),
						agentDir: session.getCwd(),
						homeDir: session.getCwd(),
					}),
					shell,
				};
			},
		});
		const { shell } = await fixture();
		const workspace = join(cwd, "new workspace");
		await mkdir(workspace);
		const oldTheme = join(cwd, "old.json");
		const newTheme = join(workspace, "new.json");
		await writeFile(oldTheme, JSON.stringify({ ...DARK_THEME, name: "old-workspace-theme" }));
		await writeFile(newTheme, JSON.stringify({ ...DARK_THEME, name: "new-workspace-theme" }));
		const journal = SessionManager.create(workspace, cwd);
		await journal.appendMessage({ role: "user", content: "Other workspace history", timestamp: 1 });
		await journal.appendSessionInfo("Other workspace");
		target = required(journal.getSessionFile());
		await journal.close();
		const ui = await launch(runtime, {
			themePaths: (path) => [path === cwd ? oldTheme : newTheme],
			readKeybindings: () => ({ "app.session.resume": "ctrl+r" }),
			pasteImage: async () => ({ type: "image", mimeType: "image/png", data: "draft-image" }),
		});
		ui.terminal.enter("/old-chrome");
		await ui.see("Old workspace header");
		ui.terminal.key("\x16");
		await ui.see("Image attached");
		if (entryPoint === "extension") ui.terminal.enter("/other-workspace");
		else {
			ui.terminal.key("Unsubmitted old draft");
			ui.terminal.key("\x12");
			await ui.see("Resume session");
			ui.terminal.key("\t");
			await ui.see(/Other workspace/);
			for (const char of "Other workspace") ui.terminal.key(char);
			ui.terminal.key("\r");
		}
		await ui.see("Other workspace history");
		await ui.see("Resume chose the incoming file theme");
		await vi.waitFor(() => expect(ui.terminal.output).toContain("title better-pi"));
		expect(ui.screen()).not.toMatch(
			/Old workspace status|Old workspace header|Draft placed by old extension|Unsubmitted old draft/,
		);
		ui.terminal.enter("Fresh workspace prompt");
		await ui.see("New workspace answer");
		expect(runtime.messages).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: [{ type: "text", text: "Fresh workspace prompt" }],
			}),
		);
		ui.terminal.enter("/theme");
		await ui.see("new-workspace-theme");
		expect(ui.screen()).not.toContain("old-workspace-theme");
		ui.terminal.key("\x1b");
		await ui.quit();
	},
);

it("Makes configured file themes available to the first real SessionStart handler", async () => {
	const { cwd, shell } = await fixture();
	const file = join(cwd, "startup.json");
	await writeFile(file, JSON.stringify({ ...DARK_THEME, name: "startup-fixture" }));
	const faux = fauxProvider({ provider: "startup-theme-test" });
	const models = await ModelRuntime.create({ providerFactories: { [faux.provider.id]: () => faux.provider } });
	const session = SessionManager.inMemory(cwd);
	const settings = SettingsManager.inMemory();
	const loaded = await loadExtensions([], {
		cwd,
		codingAgentEntry: new URL("../../../src/index.ts", import.meta.url).pathname,
		inlineExtensions: [
			(pi) => {
				pi.on("session_start", (event, ctx) => {
					expect(event.reason).toBe("startup");
					expect(ctx.ui.getAllThemes()).toContainEqual({ name: "startup-fixture", path: file });
					expect(ctx.ui.getTheme("startup-fixture")?.name).toBe("startup-fixture");
					expect(ctx.ui.setTheme("startup-fixture").success).toBe(true);
					ctx.ui.notify("Startup chose the file theme");
				});
			},
		],
	});
	expect(loaded.errors).toEqual([]);
	const runtime = new SessionRuntime({
		session,
		settings,
		model: faux.getModel(),
		models,
		shell,
		resources: new ResourceLoader({ cwd, agentDir: cwd, homeDir: cwd }),
		extensions: new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, session, new ModelRegistry(models)),
	});
	const ui = await launch(runtime, { initializeRuntime: true, themePaths: [file] });
	await ui.see("Startup chose the file theme");
	expect(settings.getThemeSetting()).toBe("startup-fixture");
	await ui.quit();
});

it("Shows loaded hook sources and load diagnostics together in /hooks", async () => {
	const { cwd, runtime } = await fixture();
	await writeFile(
		join(cwd, "hooks.json"),
		JSON.stringify([
			{ event: "UserPromptSubmit", command: "echo watching" },
			{ event: "not-a-hook", command: "echo invalid" },
		]),
	);
	const loaded = await loadHooks({ cwd, agentDir: cwd, projectTrusted: false });
	const ui = await launch(runtime, { hooks: () => loaded.hooks, hookDiagnostics: () => loaded.diagnostics });
	ui.terminal.enter("/hooks");
	await ui.see(/UserPromptSubmit · .*hooks\.json · echo\s+watching/);
	expect(ui.screen().match(/unknown event "not-a-hook"/g)).toHaveLength(2);
	await ui.quit();
});

it("Rejects the same NUL-containing attachment through argv and the interactive composer", async () => {
	const { runtime, cwd } = await fixture();
	await writeFile(join(cwd, "binary.txt"), "before\0after");
	await expect(prepareInitialMessage({ messages: [], fileArgs: ["binary.txt"] }, cwd)).rejects.toThrow(
		"Unsupported binary attachment",
	);
	const ui = await launch(runtime);
	ui.terminal.enter("Read @binary.txt");
	await ui.see("Unsupported binary attachment");
	expect(runtime.messages.some(({ role }) => role === "user")).toBe(false);
	ui.terminal.key("\x03");
	await ui.quit();
});

it("makes the trusted replacement theme available during its session_start handler", async () => {
	let trusted = false;
	const { runtime, cwd, buildGeneration } = await fixture([], {
		extensions: [
			(pi) => {
				pi.on("session_start", ({ reason }, ctx) => {
					if (reason !== "reload") return;
					const selected = ctx.ui.setTheme("trusted-only");
					ctx.ui.notify(selected.success ? "Trusted startup chose its theme" : String(selected.error));
				});
			},
		],
		buildGeneration: async (session) => {
			const generation = await buildGeneration(session);
			return {
				...generation,
				settings: SettingsManager.inMemory({}, { projectTrusted: trusted }),
				projectTrusted: trusted,
			};
		},
	});
	const file = join(cwd, ".bpi", "themes", "trusted.json");
	const ui = await launch(runtime, {
		agentDir: cwd,
		trust: {
			decision: "undecided",
			async apply(choice) {
				trusted = choice !== "deny";
				await mkdir(join(cwd, ".bpi", "themes"), { recursive: true });
				await writeFile(file, JSON.stringify({ ...DARK_THEME, name: "trusted-only" }));
				await runtime.reload();
			},
		},
	});
	await ui.see("Trust this project?");
	ui.terminal.key("\r");
	await ui.see("Trusted startup chose its theme");
	expect(runtime.settingsManager.getThemeSetting()).toBe("trusted-only");
	await ui.quit();
});

it.each([0, 1])(
	"keeps overlapping host hints and key handling independent when host %i closes first",
	async (first) => {
		const baseline = getKeybindings();
		const makeHost = async (moveLeft: string) => {
			const { runtime } = await fixture([], {
				extensions: [
					(pi) =>
						pi.registerCommand("host-key", {
							async handler(args, ctx) {
								await Promise.resolve();
								ctx.ui.notify(`Movement ${keyText("tui.editor.cursorLeft")}`);
							},
						}),
				],
			});
			const stop = new AbortController();
			return {
				stop,
				runtime,
				ui: await start(runtime, {
					signal: stop.signal,
					readKeybindings: () => ({ "tui.editor.cursorLeft": moveLeft }),
				}),
			};
		};
		const hosts = [await makeHost("alt+j"), await makeHost("alt+k")];
		const [a, b] = hosts;
		if (!a || !b) throw new Error("Expected two hosts");
		try {
			expect(getKeybindings()).toBe(baseline);
			for (const [host, hint, key] of [
				[a, "Alt+J", "j"],
				[b, "Alt+K", "k"],
			] as const) {
				await host.runtime.prompt("/host-key");
				await host.ui.see(new RegExp(`Movement.*${hint.at(-1)}`, "i"));
				host.ui.terminal.key("ab");
				host.ui.terminal.key(`\x1b${key}`);
				host.ui.terminal.key("x");
				await host.ui.see("❯ axb");
			}
			const closing = first === 0 ? a : b;
			const surviving = first === 0 ? b : a;
			closing.stop.abort();
			expect(await closing.ui.closed).toBe(130);
			expect(getKeybindings()).toBe(baseline);
			surviving.ui.terminal.key(`\x1b${first === 0 ? "k" : "j"}`);
			surviving.ui.terminal.key("y");
			await surviving.ui.see("❯ ayxb");
		} finally {
			for (const host of hosts) host.stop.abort();
			await Promise.all(hosts.map(({ ui }) => ui.closed));
		}
		expect(getKeybindings()).toBe(baseline);
	},
);
