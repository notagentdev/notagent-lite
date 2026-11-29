import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { createModels, getProjectTrust, loadExtensionsFor, type StartupOptions } from "../../src/cli/startup.ts";
import { getAgentPaths, type ProjectTrustContext, TrustStore } from "../../src/config/index.ts";
import { SessionRuntime } from "../../src/core/index.ts";
import type { ExtensionAPI, ProjectTrustEventResult } from "../../src/extensions/index.ts";
import { ModelRuntime } from "../../src/models/index.ts";
import * as modes from "../../src/modes/index.ts";
import { DARK_THEME } from "../../src/ui/index.ts";
import { start, wrappedText } from "../modes/interactive/harness.ts";
import { fixture as baseFixture, capture, piped } from "./fixture.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function save(path: string, contents = "") {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, contents);
}

async function fixture(...args: Parameters<typeof baseFixture>) {
	const f = await baseFixture(...args);
	vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", join(f.cwd, "home"));
	return f;
}

async function interactiveFixture(...args: Parameters<typeof fixture>) {
	const f = await fixture(...args);
	const stdin = Object.assign(piped(), { isTTY: true });
	const output = capture();
	const stdout = Object.assign(output.stream, { isTTY: true });
	const ready = Promise.withResolvers<Awaited<ReturnType<typeof start>>>();
	vi.spyOn(modes, "runInteractiveMode").mockImplementationOnce(async (runtime, options) => {
		try {
			const app = await start(runtime, options);
			ready.resolve(app);
			return await app.closed;
		} catch (error) {
			ready.reject(error);
			throw error;
		}
	});
	return {
		...f,
		stdin,
		output,
		ready: ready.promise,
		launch: (args: string[] = [], options: Parameters<typeof f.run>[1] = {}) =>
			f.run([...f.baseArgs, "--offline", "--no-session", ...args], { stdin, stdout, ...options }),
	};
}

it("starts interactively without asking, saving or showing a skipped notice for an empty project", async () => {
	const f = await interactiveFixture();
	await mkdir(join(f.cwd, ".notagent-lite"));
	await mkdir(join(f.cwd, ".pi"));
	const result = f.launch();
	const ui = await f.ready;
	try {
		expect(f.output.text()).not.toContain("Trust project resources");
		expect(ui.screen()).not.toContain("Project-local resources skipped");
		await expect(readFile(getAgentPaths(f.agentDir).trust)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await ui.quit();
		expect(await result.done, result.stderr.text()).toBe(0);
		f.stdin.destroy();
	}
});

it("renders startup failures as warnings and quits successfully with malformed settings", async () => {
	const f = await interactiveFixture();
	const settings = getAgentPaths(f.agentDir).settings;
	const brokenExtension = join(f.cwd, "broken-extension.ts");
	await save(settings, '{"theme": oops');
	await save(brokenExtension, 'export default () => { throw new Error("Cannot load the fixture extension"); };');
	const result = f.launch(["-e", brokenExtension]);
	const ui = await f.ready;
	try {
		await ui.seeWrapped(`Warning: Extension ${brokenExtension}: Cannot load the fixture extension`);
		await ui.seeWrapped(`Warning: Unable to load global settings (${settings}):`);
		expect(ui.screen().match(new RegExp(wrappedText(settings), "g"))).toHaveLength(1);
	} finally {
		await ui.quit();
		f.stdin.destroy();
	}
	expect(await result.done).toBe(0);
	expect(result.stderr.text()).toBe("");
});

it("renders one startup warning for a missing configured package", async () => {
	const f = await interactiveFixture();
	await save(getAgentPaths(f.agentDir).settings, '{"packages":["./missing-package"]}');
	await save(join(f.cwd, "AGENTS.md"), "Project context");
	const result = f.launch();
	try {
		await vi.waitFor(() => expect(f.output.text()).toContain("Trust project resources"));
		f.stdin.write("n\r");
		const ui = await f.ready;
		try {
			expect(ui.screen().match(/Warning: \.\/missing-package: Configured package is missing/g)).toHaveLength(1);
		} finally {
			await ui.quit();
		}
		expect(await result.done).toBe(0);
		expect(result.stderr.text()).toBe("");
	} finally {
		f.stdin.destroy();
	}
});

it("shows a failed theme save once in the interface and exits successfully", async () => {
	const f = await interactiveFixture();
	const settings = getAgentPaths(f.agentDir).settings;
	const broken = '{"theme": oops';
	await save(settings, broken);
	const result = f.launch();
	const ui = await f.ready;
	try {
		ui.terminal.enter("/theme");
		await ui.see(/^ +Theme$/m);
		ui.terminal.key("\x1b[B");
		ui.terminal.key("\r");
		await ui.seeWrapped(`Warning: Unable to save global settings (${settings}): Unexpected token 'o'`);
		expect(ui.screen().match(/Unable to save global settings/g)).toHaveLength(1);
		ui.terminal.enter("/quit");
		expect(await result.done).toBe(0);
		expect(result.stderr.text()).toBe("");
		expect(await readFile(settings, "utf8")).toBe(broken);
	} finally {
		f.stdin.destroy();
	}
});

it("reports only the late theme save at exit when another failure was shown in the interface", async () => {
	const f = await interactiveFixture();
	const settings = getAgentPaths(f.agentDir).settings;
	await save(settings, '{"theme": oops');
	const changed = vi.fn();
	const result = f.launch([], {
		extensionFactories: [
			(pi) => {
				pi.on("session_shutdown", (event, ctx) => {
					changed(ctx.ui.setTheme("light").success);
				});
			},
		],
	});
	const ui = await f.ready;
	try {
		ui.terminal.enter("/theme");
		await ui.see(/^ +Theme$/m);
		ui.terminal.key("\x1b[B");
		ui.terminal.key("\r");
		await ui.seeWrapped(`Warning: Unable to save global settings (${settings}): Unexpected token 'o'`);
		expect(ui.screen().match(/Unable to save global settings/g)).toHaveLength(1);
		ui.terminal.enter("/quit");
		expect(await result.done).toBe(1);
		expect(changed).toHaveBeenCalledExactlyOnceWith(true);
		expect(result.stderr.text().match(/Unable to save global settings/g)).toHaveLength(1);
		expect(result.stderr.text()).toContain(settings);
	} finally {
		f.stdin.destroy();
	}
});

it("excludes a replaced extension from voting before loading project extensions", async () => {
	const f = await fixture([fauxAssistantMessage("OK")]);
	await save(getAgentPaths(f.agentDir).settings, '{"defaultProjectTrust":"never"}');
	await save(
		join(f.cwd, ".notagent-lite", "extensions", "project.ts"),
		`
		export default () => { throw new Error("Project factory ran"); };
	`,
	);
	const vote = vi.fn();
	const trusted = vi.fn();
	const result = f.run([...f.baseArgs, "--offline", "--no-session", "-p", "hello"], {
		extensionFactories: [
			(pi) => {
				pi.registerFlag("choice", { type: "boolean" });
				pi.on("session_start", (event, ctx) => trusted(ctx.isProjectTrusted()));
			},
			{
				name: "fallback",
				replaceable: true,
				factory(pi) {
					pi.registerFlag("choice", { type: "boolean" });
					pi.on("project_trust", () => {
						vote();
						return { trusted: "yes" };
					});
				},
			},
		],
	});
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(vote).not.toHaveBeenCalled();
	expect(trusted).toHaveBeenCalledExactlyOnceWith(false);
	expect(result.stderr.text()).not.toContain("Project factory ran");
});

it("delivers trust bus messages once to eligible peers before they vote", async () => {
	const f = await fixture([fauxAssistantMessage("OK")]);
	await save(
		join(f.cwd, ".notagent-lite", "extensions", "project.ts"),
		`
		export default (pi) => {
			pi.events.on("vote", (value) => pi.events.emit("gated received vote", value));
			pi.on("project_trust", () => { throw new Error("Project voted"); });
		};
	`,
	);
	const received = vi.fn();
	const own = vi.fn();
	const leaked = vi.fn();
	const failed = vi.fn();
	const gated = vi.fn();
	const trusted = vi.fn();
	const result = f.run([...f.baseArgs, "--offline", "--no-session", "-p", "hello"], {
		extensionFactories: [
			(pi) => {
				pi.events.on("vote", own);
				pi.events.on("gated received vote", gated);
				pi.events.on("failed emission", leaked);
				pi.on("project_trust", () => {
					pi.events.emit("vote", "allow");
					return { trusted: "undecided" };
				});
			},
			(pi) => {
				pi.events.on("vote", failed);
				pi.events.emit("failed emission", undefined);
				throw new Error("Failed factory");
			},
			(pi) => {
				pi.events.on("vote", received);
				pi.on("project_trust", () => ({ trusted: received.mock.calls.length ? "yes" : "undecided" }));
				pi.on("session_start", (event, ctx) => {
					trusted(ctx.isProjectTrusted());
					pi.events.emit("vote", "session");
				});
			},
		],
	});
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(trusted).toHaveBeenCalledExactlyOnceWith(true);
	expect(received.mock.calls).toEqual([["allow"], ["session"]]);
	expect(own.mock.calls).toEqual(received.mock.calls);
	expect(failed).not.toHaveBeenCalled();
	expect(leaked).not.toHaveBeenCalled();
	expect(gated).toHaveBeenCalledExactlyOnceWith("session");
	expect(result.stderr.text()).not.toContain("Project voted");
});

it.each(["saved", "invocation"] as const)(
	"keeps other user registrations when a project MCP server wins with %s trust",
	async (decision) => {
		const f = await fixture([fauxAssistantMessage("OK")]);
		await save(
			join(f.cwd, ".notagent-lite", "extensions", "project.ts"),
			`
			export default (pi) => pi.registerMcpServer("shared", { command: "project", enabled: false });
		`,
		);
		if (decision === "saved") await new TrustStore(f.agentDir).setProjectTrust(f.cwd, true);
		const state = vi.fn();
		const factory = vi.fn((pi: ExtensionAPI) => {
			pi.registerFlag("other", { type: "string", default: "user" });
			if (!pi.getMcpServers().some(({ name }) => name === "shared")) {
				pi.registerMcpServer("shared", { command: "user", enabled: false });
			}
			pi.registerMcpServer("other", { command: "other", enabled: false });
			pi.on("session_start", () => {
				state(
					pi.getFlag("other"),
					pi.getMcpServers().map(({ name, config }) => [name, "command" in config ? config.command : undefined]),
				);
			});
		});
		const result = f.run(
			[...f.baseArgs, "--offline", "--no-session", "-p", "hello", ...(decision === "invocation" ? ["--trust"] : [])],
			{ extensionFactories: [factory] },
		);
		expect(await result.done, result.stderr.text()).toBe(0);
		expect(factory).toHaveBeenCalledOnce();
		expect(state).toHaveBeenCalledExactlyOnceWith("user", [
			["shared", "project"],
			["other", "other"],
		]);
		expect(result.stderr.text()).not.toContain('MCP server "shared" is already registered');
	},
);

it.each(["saved", "invocation"] as const)(
	"resolves competing flag defaults by final order at session start with %s trust",
	async (decision) => {
		const f = await fixture([fauxAssistantMessage("OK")]);
		await save(
			join(f.cwd, ".notagent-lite", "extensions", "project.ts"),
			`
			export default (pi) => {
				pi.registerFlag("choice", { type: "string", default: "project" });
				pi.registerFlag("explicit", { type: "boolean", default: true });
			};
		`,
		);
		if (decision === "saved") await new TrustStore(f.agentDir).setProjectTrust(f.cwd, true);
		const values = vi.fn();
		const factory = vi.fn((pi: ExtensionAPI) => {
			pi.registerFlag("choice", { type: "string", default: "user" });
			pi.registerFlag("explicit", { type: "boolean", default: true });
			const initial = pi.getFlag("choice");
			pi.on("session_start", () => values(initial, pi.getFlag("choice"), pi.getFlag("explicit")));
		});
		const result = f.run(
			[
				...f.baseArgs,
				"--offline",
				"--no-session",
				"-p",
				"hello",
				"--explicit=false",
				...(decision === "invocation" ? ["--trust"] : []),
			],
			{ extensionFactories: [factory] },
		);
		expect(await result.done, result.stderr.text()).toBe(0);
		expect(factory).toHaveBeenCalledOnce();
		expect(values).toHaveBeenCalledExactlyOnceWith(decision === "saved" ? "user" : "project", "project", false);
	},
);

it.each([false, true])(
	"checks models against the invocation catalogue with a trust gate present: %s",
	async (gated) => {
		const f = await fixture();
		if (gated) await save(join(f.cwd, "AGENTS.md"), "Project context");
		const defaults = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
		const id = defaults.getModels("anthropic")[0]?.id;
		await defaults.close();
		if (!id) throw new Error("The default Anthropic catalogue is empty.");
		const factory = vi.fn((pi: ExtensionAPI) => {
			pi.registerVirtualModel({
				provider: "anthropic",
				id,
				name: "Host virtual",
				route: () => {
					throw new Error("This test does not invoke the virtual model");
				},
			});
		});
		const argv = ["--offline"];
		const report = vi.fn();
		const startup: StartupOptions = {
			argv,
			args: parseArgs(argv),
			cwd: f.cwd,
			agentDir: f.agentDir,
			env: process.env,
			report,
			mode: "print",
			extensionFactories: [factory],
			modelOptions: { providerFactories: {} },
		};
		const { signal } = new AbortController();
		const trust = await getProjectTrust(f.cwd, startup, signal);
		const models = await createModels(startup, f.cwd, signal);
		try {
			const { loaded } = await loadExtensionsFor(startup, f.cwd, trust.settings, models, trust.preloaded);
			try {
				expect(report).not.toHaveBeenCalled();
				expect(factory).toHaveBeenCalledOnce();
				expect(models.getModel("anthropic", id)?.name).toBe("Host virtual");
			} finally {
				loaded.runtime.invalidate();
			}
		} finally {
			trust.preloaded?.loader.invalidate();
			await models.close();
		}
	},
);

it.each(["success", "abort"] as const)("revokes captured project trust UI methods after %s", async (outcome) => {
	const f = await fixture();
	await save(join(f.cwd, "AGENTS.md"), "Project context");
	const controller = new AbortController();
	const entered = Promise.withResolvers<ProjectTrustContext["ui"]>();
	const ui = {
		notify: vi.fn(),
		input: vi.fn(async () => undefined),
		select: vi.fn(async () => undefined),
		confirm: vi.fn(async () => true),
	};
	const argv = ["--offline"];
	const startup: StartupOptions = {
		argv,
		args: parseArgs(argv),
		cwd: f.cwd,
		agentDir: f.agentDir,
		env: process.env,
		report: vi.fn(),
		mode: "interactive",
		extensionFactories: [
			(pi) => {
				pi.on("project_trust", async (event, ctx) => {
					ctx.ui.notify("during trust");
					entered.resolve(ctx.ui);
					if (outcome === "abort") {
						await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve()));
					}
					return { trusted: "yes" };
				});
			},
		],
	};
	const resolution = getProjectTrust(f.cwd, startup, controller.signal, ui);
	const { notify, input, select, confirm } = await entered.promise;
	const checkRevoked = () => {
		expect(() => notify("late")).toThrow("no longer active");
		expect(() => input("late")).toThrow("no longer active");
		expect(() => select("late", ["yes"])).toThrow("no longer active");
		expect(() => confirm("late", "late")).toThrow("no longer active");
	};
	if (outcome === "abort") {
		const reason = new Error("Trust interrupted");
		controller.abort(reason);
		await expect(resolution).rejects.toBe(reason);
		checkRevoked();
	} else {
		const trust = await resolution;
		expect(trust.decision).toBe(true);
		const models = await ModelRuntime.create({ providerFactories: {} });
		try {
			const { loaded } = await loadExtensionsFor(startup, f.cwd, trust.settings, models, trust.preloaded);
			try {
				loaded.runtime.assertActive();
				checkRevoked();
			} finally {
				loaded.runtime.invalidate();
			}
		} finally {
			trust.preloaded?.loader.invalidate();
			await models.close();
		}
	}

	expect(ui.notify).toHaveBeenCalledExactlyOnceWith("during trust");
	expect(ui.input).not.toHaveBeenCalled();
	expect(ui.select).not.toHaveBeenCalled();
	expect(ui.confirm).not.toHaveBeenCalled();
});

it.each(["saved", "undecided", "invocation"] as const)(
	"runs the same inline factory once per generation with %s trust",
	async (decision) => {
		const f = await interactiveFixture();
		await save(join(f.cwd, "AGENTS.md"), "Project context");
		if (decision === "saved") await new TrustStore(f.agentDir).setProjectTrust(f.cwd, true);
		const decide = vi.fn();
		const started = vi.fn();
		const factory = vi.fn((pi: ExtensionAPI) => {
			pi.on("project_trust", (): ProjectTrustEventResult => {
				decide();
				return { trusted: decision === "undecided" ? "yes" : "undecided" };
			});
			pi.on("session_start", ({ reason }) => started(reason));
		});
		const result = f.launch(decision === "invocation" ? ["--trust"] : [], { extensionFactories: [factory] });
		const ui = await f.ready;
		try {
			expect(factory).toHaveBeenCalledTimes(1);
			expect(started.mock.calls).toEqual([["startup"]]);
			ui.terminal.enter("/new");
			await vi.waitFor(() => expect(started.mock.calls).toEqual([["startup"], ["new"]]));
			expect(factory).toHaveBeenCalledTimes(2);
			expect(decide).toHaveBeenCalledTimes(decision === "invocation" ? 0 : 2);
		} finally {
			await ui.quit();
			expect(await result.done, result.stderr.text()).toBe(0);
			f.stdin.destroy();
		}
	},
);

it("loads each extension once and reports a missing package once in undecided print mode", async () => {
	const f = await fixture([fauxAssistantMessage("Print response")]);
	await save(join(f.cwd, "AGENTS.md"), "Project context");
	await save(getAgentPaths(f.agentDir).settings, '{"packages":["./missing-package"]}');
	const started = vi.fn();
	const factory = vi.fn((pi: ExtensionAPI) => {
		pi.on("session_start", () => {
			started();
		});
	});
	const result = f.run([...f.baseArgs, "--offline", "--no-session", "-p", "hello"], {
		extensionFactories: [factory],
	});
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(factory).toHaveBeenCalledTimes(1);
	expect(started).toHaveBeenCalledTimes(1);
	expect(result.stderr.text().match(/Configured package is missing/g)).toHaveLength(1);
	expect(result.stdout.text()).toContain("Print response");
});

it.each(["throws", "aborts"] as const)("releases the bootstrap API when trust resolution %s", async (failure) => {
	const f = await fixture();
	await save(join(f.cwd, "AGENTS.md"), "Project context");
	const controller = new AbortController();
	const { signal } = controller;
	const started = Promise.withResolvers<void>();
	const reason = new Error("Trust interrupted");
	const factory = vi.fn((pi: ExtensionAPI) => {
		pi.on("project_trust", async (): Promise<ProjectTrustEventResult> => {
			started.resolve();
			if (failure === "aborts")
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			return { trusted: "undecided" };
		});
	});
	const resolution = getProjectTrust(
		f.cwd,
		{
			argv: [],
			args: parseArgs([]),
			cwd: f.cwd,
			agentDir: f.agentDir,
			env: process.env,
			extensionFactories: [factory],
			report: vi.fn(),
			mode: "interactive",
		},
		signal,
		undefined,
		async () => {
			throw reason;
		},
	);
	await started.promise;
	if (failure === "aborts") controller.abort(reason);
	await expect(resolution).rejects.toBe(reason);
	const api = factory.mock.calls[0]?.[0];
	expect(api).toBeDefined();
	expect(() => api?.registerCommand("stale", { handler: async () => undefined })).toThrow("stale");
});

const conventional: readonly { name: string; parts: readonly string[]; directory: boolean; contents?: string }[] = [
	{ name: "project settings", parts: [".notagent-lite", "settings.json"], directory: false, contents: "{}" },
	{
		name: "project packages configured in settings",
		parts: [".notagent-lite", "settings.json"],
		directory: false,
		contents: '{"packages":["./package"]}',
	},
	{ name: "project hooks", parts: [".notagent-lite", "hooks.json"], directory: false, contents: "[]" },
	{ name: "notagent-lite extensions", parts: [".notagent-lite", "extensions"], directory: true },
	{ name: "pi extensions", parts: [".pi", "extensions"], directory: true },
	{ name: "notagent-lite skills", parts: [".notagent-lite", "skills"], directory: true },
	{ name: "pi skills", parts: [".pi", "skills"], directory: true },
	{ name: "notagent-lite prompt templates", parts: [".notagent-lite", "prompts"], directory: true },
	{ name: "pi prompt templates", parts: [".pi", "prompts"], directory: true },
	{ name: "project themes", parts: [".notagent-lite", "themes"], directory: true },
	{ name: "the project system prompt", parts: [".notagent-lite", "SYSTEM.md"], directory: false, contents: "Prompt" },
	{
		name: "the project append system prompt",
		parts: [".notagent-lite", "APPEND_SYSTEM.md"],
		directory: false,
		contents: "Append",
	},
	{ name: "project .agents skills", parts: [".agents", "skills"], directory: true },
	{ name: "project AGENTS.md", parts: ["AGENTS.md"], directory: false, contents: "Project context" },
];

it.each(conventional)(
	"asks for trust when $name is the only project resource",
	async ({ parts, directory, contents }) => {
		const f = await interactiveFixture();
		const path = join(f.cwd, ...parts);
		if (directory) await mkdir(path, { recursive: true });
		else await save(path, contents);
		const result = f.launch();
		try {
			await vi.waitFor(() => expect(f.output.text()).toContain("Trust project resources"));
			f.stdin.write("n\r");
			const ui = await f.ready;
			await ui.see("Project-local resources skipped");
			if (parts[0] === "AGENTS.md")
				await ui.seeWrapped(`${path}: Skipped automatic context because the project is untrusted`);
			expect(f.output.text().match(/Trust project resources/g)).toHaveLength(1);
			await ui.quit();
			expect(await result.done, result.stderr.text()).toBe(0);
			expect(await new TrustStore(f.agentDir).isProjectTrusted(f.cwd)).toBe(false);
		} finally {
			f.stdin.destroy();
		}
	},
);

it("asks for ancestor .agents skills and loads them only when the project is trusted", async () => {
	const f = await interactiveFixture();
	const cwd = join(f.cwd, "child");
	await mkdir(cwd);
	await save(
		join(f.cwd, ".agents", "skills", "ancestor", "SKILL.md"),
		"---\nname: ancestor\ndescription: A skill\n---\nBody",
	);
	const result = f.launch([], { cwd });
	try {
		await vi.waitFor(() => expect(f.output.text()).toContain("Trust project resources"));
		f.stdin.write("y\r");
		const ui = await f.ready;
		await ui.see("ancestor");
		await ui.quit();
		expect(await result.done, result.stderr.text()).toBe(0);
	} finally {
		f.stdin.destroy();
	}
});

it("loads the user's own .agents skills without making them a project trust gate", async () => {
	const f = await interactiveFixture();
	vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", f.cwd);
	const cwd = join(f.cwd, "child");
	await mkdir(cwd);
	await save(
		join(f.cwd, ".agents", "skills", "personal", "SKILL.md"),
		"---\nname: personal\ndescription: A skill\n---\nBody",
	);
	const result = f.launch([], { cwd });
	const ui = await f.ready;
	try {
		expect(f.output.text()).not.toContain("Trust project resources");
		await ui.see("personal");
		await expect(readFile(getAgentPaths(f.agentDir).trust)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await ui.quit();
		expect(await result.done, result.stderr.text()).toBe(0);
		f.stdin.destroy();
	}
});

it("initializes once after declining trust, shows the skipped notice and still supports explicit attachments", async () => {
	const f = await interactiveFixture([fauxAssistantMessage("Attachment received")]);
	await save(join(f.cwd, ".notagent-lite", "prompts", "gated.md"), "Gated text");
	await save(join(f.cwd, "project-input.txt"), "project attachment");
	const initialize = vi.spyOn(SessionRuntime.prototype, "initialize");
	const started = vi.fn();
	const result = f.launch([], {
		extensionFactories: [
			(pi) => {
				pi.on("session_start", started);
			},
		],
	});
	try {
		await vi.waitFor(() => expect(f.output.text()).toContain("Trust project resources"));
		expect(initialize).not.toHaveBeenCalled();
		f.stdin.write("n\r");
		const ui = await f.ready;
		try {
			await ui.see("Project-local resources skipped");
			expect(initialize).toHaveBeenCalledOnce();
			expect(started).toHaveBeenCalledOnce();
			ui.terminal.enter("read @project-input.txt");
			await ui.see("Attachment received");
			await ui.see("project attachment");
		} finally {
			await ui.quit();
		}
		expect(await result.done, result.stderr.text()).toBe(0);
	} finally {
		f.stdin.destroy();
	}
});

it.each(["startup", "reload"] as const)(
	"loads the trusted project theme before the %s session_start handler",
	async (reason) => {
		const f = await interactiveFixture([fauxAssistantMessage("Skill accepted")]);
		const theme = join(f.cwd, ".notagent-lite", "themes", "trusted.json");
		await save(theme, JSON.stringify({ ...DARK_THEME, name: "trusted-only" }));
		await save(
			join(f.cwd, ".notagent-lite", "skills", "fixture-skill", "SKILL.md"),
			"---\nname: fixture-skill\ndescription: Help\n---\n",
		);
		if (reason === "reload") await new TrustStore(f.agentDir).setProjectTrust(f.cwd, false);
		const selected = vi.fn();
		const result = f.launch([], {
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (event, ctx) => {
						selected(event.reason, ctx.isProjectTrusted(), ctx.ui.setTheme("trusted-only").success);
					});
				},
			],
		});
		try {
			if (reason === "startup") {
				await vi.waitFor(() => expect(f.output.text()).toContain("Trust project resources"));
				expect(selected).not.toHaveBeenCalled();
				f.stdin.write("y\r");
			}
			const ui = await f.ready;
			try {
				if (reason === "reload") {
					await ui.see("Project-local resources skipped");
					expect(selected).toHaveBeenCalledExactlyOnceWith("startup", false, false);
					ui.terminal.enter("/trust");
					await ui.see("Project trust");
					ui.terminal.key("\r");
					await ui.see("Saved project trust");
				}
				expect(selected).toHaveBeenLastCalledWith(reason, true, true);
				expect(selected).toHaveBeenCalledTimes(reason === "startup" ? 1 : 2);
				ui.terminal.enter("/skill:fixture-skill");
				await ui.see("Skill accepted");
			} finally {
				await ui.quit();
			}
			expect(await result.done, result.stderr.text()).toBe(0);
		} finally {
			f.stdin.destroy();
		}
	},
);

it.each(["always", "never"] as const)("uses global %s without an interactive trust question", async (policy) => {
	const f = await interactiveFixture();
	await save(join(f.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: policy }));
	await save(join(f.cwd, ".notagent-lite", "settings.json"), "{}");
	const result = f.launch();
	const ui = await f.ready;
	try {
		expect(f.output.text()).not.toContain("Trust project resources");
		ui.terminal.enter("/trust");
		await ui.see(`${policy === "always" ? "Trusted" : "Untrusted"} · defaultProjectTrust`);
		ui.terminal.key("\x1b");
	} finally {
		await ui.quit();
		expect(await result.done, result.stderr.text()).toBe(0);
		f.stdin.destroy();
	}
});

it.each(["always", "never", "ask"] as const)("applies %s in print mode without asking or saving", async (policy) => {
	const f = await fixture([fauxAssistantMessage("done")]);
	await save(join(f.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: policy }));
	await save(join(f.cwd, ".notagent-lite", "settings.json"), "{}");
	const events = vi.fn();
	const result = f.run([...f.baseArgs, "--offline", "--no-session", "-p", "run"], {
		extensionFactories: [
			(pi) => {
				pi.on("session_start", (event, ctx) => {
					events(ctx.isProjectTrusted());
				});
			},
		],
	});
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(events).toHaveBeenCalledExactlyOnceWith(policy === "always");
	expect(result.stdout.text()).not.toContain("Trust project resources");
	await expect(readFile(getAgentPaths(f.agentDir).trust)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reports throwing trust handlers, skips undecided answers and remembers the first decisive answer", async () => {
	const f = await fixture([fauxAssistantMessage("done")]);
	await save(
		join(f.cwd, ".notagent-lite", "extensions", "project.ts"),
		'export default (pi) => pi.on("project_trust", () => { throw Error("project handler ran"); });',
	);
	await save(
		join(f.agentDir, "extensions", "user.ts"),
		'export default (pi) => pi.on("project_trust", () => { throw Error("user handler failed"); });',
	);
	const extension = join(f.cwd, "cli.ts");
	await save(extension, 'export default (pi) => pi.on("project_trust", () => ({trusted: "undecided"}));');
	const decisive = vi.fn(() => ({ trusted: "no", remember: true }) as const);
	const ignored = vi.fn(() => ({ trusted: "yes" }) as const);
	await new TrustStore(f.agentDir).setProjectTrust(f.cwd, true);
	const result = f.run([...f.baseArgs, "--offline", "--no-session", "-p", "-e", extension, "run"], {
		extensionFactories: [
			(pi) => {
				pi.on("project_trust", decisive);
			},
			(pi) => {
				pi.on("project_trust", ignored);
			},
		],
	});
	expect(await result.done, result.stderr.text()).toBe(0);
	expect(result.stderr.text()).toContain("user handler failed");
	expect(result.stderr.text()).not.toContain("project handler ran");
	expect(decisive).toHaveBeenCalledOnce();
	expect(ignored).not.toHaveBeenCalled();
	expect(await new TrustStore(f.agentDir).resolveProjectTrust(f.cwd)).toBe(false);
});

it("offers a terminal dialog to a command-line extension before the built-in trust question", async () => {
	const f = await interactiveFixture();
	await save(join(f.cwd, ".notagent-lite", "hooks.json"), "[]");
	const extension = join(f.cwd, "trust.ts");
	await save(
		extension,
		`export default (pi) => {
		let notifyDuringTrust;
		pi.on("project_trust", async (event, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui") throw Error("Expected interactive context");
			const option = await ctx.ui.select("Extension trust choice", ["Approve project", "Defer"]);
			if (option === "Approve project") {
				const note = await ctx.ui.input("Approval note");
				ctx.ui.notify(note);
				notifyDuringTrust = ctx.ui.notify;
				return { trusted: "yes", remember: true };
			}
			return { trusted: "undecided" };
		});
		pi.on("session_start", (event, ctx) => {
			try {
				notifyDuringTrust("stale trust notice");
			} catch (error) {
				if (!error.message.includes("no longer active")) throw error;
				ctx.ui.notify("session UI is active");
			}
		});
	};`,
	);
	const result = f.launch(["-e", extension]);
	try {
		await vi.waitFor(() => expect(f.output.text()).toContain("Extension trust choice"));
		f.stdin.write("1\r");
		await vi.waitFor(() => expect(f.output.text()).toContain("Approval note"));
		f.stdin.write("approved by extension\r");
		const ui = await f.ready;
		await ui.see("approved by extension");
		await ui.see("session UI is active");
		expect(ui.screen()).not.toContain("stale trust notice");
		expect(result.stderr.text()).not.toContain("approved by extension");
		expect(f.output.text()).not.toContain("Trust project resources");
		expect(await new TrustStore(f.agentDir).isProjectTrusted(f.cwd)).toBe(true);
		await ui.quit();
		expect(await result.done, result.stderr.text()).toBe(0);
	} finally {
		f.stdin.destroy();
	}
});

it("leaves resources that appear after an undecided startup unloaded when a reload is dismissed", async () => {
	const f = await interactiveFixture();
	const result = f.launch();
	const ui = await f.ready;
	try {
		await save(join(f.cwd, ".notagent-lite", "prompts", "late.md"), "The late prompt");
		ui.terminal.enter("/reload");
		await ui.see("Trust project resources");
		ui.terminal.key("\x1b");
		await ui.see("Configuration and resources reloaded.");
		await expect(readFile(getAgentPaths(f.agentDir).trust)).rejects.toMatchObject({ code: "ENOENT" });
		ui.terminal.enter("/help");
		await ui.see("/trust");
		expect(ui.screen()).not.toContain("/late");
	} finally {
		await ui.quit();
		expect(await result.done, result.stderr.text()).toBe(0);
		f.stdin.destroy();
	}
});

it.each([
	{ label: "Trust", keys: "", decision: true, inherited: false },
	{ label: "Trust the parent folder", keys: "\x1b[B", decision: true, inherited: true },
	{ label: "Do not trust", keys: "\x1b[B\x1b[B", decision: false, inherited: false },
])(
	"saves the $label command choice and shows its effective source after reload",
	async ({ keys, decision, inherited }) => {
		const f = await interactiveFixture();
		const cwd = join(f.cwd, "child");
		const sibling = join(f.cwd, "sibling");
		await mkdir(cwd);
		await mkdir(sibling);
		if (inherited) await new TrustStore(f.agentDir).setProjectTrust(cwd, false);
		const result = f.launch([], { cwd });
		const ui = await f.ready;
		try {
			ui.terminal.enter("/trust");
			await ui.see(inherited ? "Untrusted · this directory" : "Undecided");
			if (keys) for (const key of keys.match(/\x1b\[B/g) ?? []) ui.terminal.key(key);
			ui.terminal.key("\r");
			// The length of the canonical path determines where this notice wraps.
			await ui.seeWrapped(`${decision ? "Trusted" : "Untrusted"} · ${inherited ? "parent folder" : "this directory"}`);
			const store = new TrustStore(f.agentDir);
			expect(await store.resolveProjectTrust(cwd)).toBe(decision);
			expect(await store.resolveProjectTrust(sibling)).toBe(inherited ? true : null);
		} finally {
			await ui.quit();
			expect(await result.done, result.stderr.text()).toBe(0);
			f.stdin.destroy();
		}
	},
);

it("shows when an invocation override still governs a newly saved trust decision", async () => {
	const f = await interactiveFixture();
	const result = f.launch(["-na"]);
	const ui = await f.ready;
	try {
		ui.terminal.enter("/trust");
		await ui.seeWrapped("Untrusted · command-line flag for this invocation");
		ui.terminal.key("\r");
		await ui.see("Saved project trust");
		// The notice includes the temporary path, so where it wraps depends on the platform's temp directory.
		await ui.see(/Untrusted\s+·\s+command-line\s+flag\s+for\s+this\s+invocation\./);
		expect(await new TrustStore(f.agentDir).isProjectTrusted(f.cwd)).toBe(true);
	} finally {
		await ui.quit();
		expect(await result.done, result.stderr.text()).toBe(0);
		f.stdin.destroy();
	}
});

it("applies invocation and extension decisions ahead of saved trust for package listing", async () => {
	const f = await fixture();
	await mkdir(join(f.cwd, "local"));
	await save(join(f.cwd, ".notagent-lite", "settings.json"), '{"packages":["./local"]}');
	await new TrustStore(f.agentDir).setProjectTrust(f.cwd, true);
	const deny = vi.fn(() => ({ trusted: "no" }) as const);
	const options = {
		extensionFactories: [
			(pi: ExtensionAPI) => {
				pi.on("project_trust", deny);
			},
		],
	};
	const denied = f.run(["list", "--offline"], options);
	expect(await denied.done, denied.stderr.text()).toBe(0);
	expect(denied.stdout.text()).toBe("");
	const overridden = f.run(["list", "--offline", "-a"], options);
	expect(await overridden.done, overridden.stderr.text()).toBe(0);
	expect(overridden.stdout.text()).toContain("project\t./local");
	expect(deny).toHaveBeenCalledOnce();
});
