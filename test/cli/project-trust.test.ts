import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { getProjectTrust } from "../../src/cli/startup.ts";
import { getAgentPaths, TrustStore } from "../../src/config/index.ts";
import { SessionRuntime } from "../../src/core/index.ts";
import type { ExtensionAPI, ProjectTrustEventResult } from "../../src/extensions/index.ts";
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

it("warns when a theme change cannot be saved and reports the cause once at exit", async () => {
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
		expect(await result.done).toBe(1);
		const lines = result.stderr.text().trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain(`Unable to save global settings (${settings})`);
		expect(lines[0]?.split(settings)).toHaveLength(2);
		expect(lines[0]?.match(/Unexpected token 'o'/g)).toHaveLength(1);
		expect(await readFile(settings, "utf8")).toBe(broken);
	} finally {
		f.stdin.destroy();
	}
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
		pi.on("project_trust", async (event, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui") throw Error("Expected interactive context");
			const option = await ctx.ui.select("Extension trust choice", ["Approve project", "Defer"]);
			if (option === "Approve project") {
				const note = await ctx.ui.input("Approval note");
				ctx.ui.notify(note);
				return { trusted: "yes", remember: true };
			}
			return { trusted: "undecided" };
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
			await ui.see(`${decision ? "Trusted" : "Untrusted"} · ${inherited ? "parent folder" : "this directory"}`);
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
		await ui.see("Untrusted · command-line flag for this invocation");
		ui.terminal.key("\r");
		await ui.see("Saved project trust");
		await ui.see("Untrusted · command-line flag for this invocation");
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
