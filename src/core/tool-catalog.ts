import { isDeepStrictEqual } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Tool, toToolDeclaration } from "@earendil-works/pi-ai";
import type { ExecutableTool } from "../agent/index.ts";
import {
	type ExtensionRunner,
	type RegisteredTool,
	type ToolDefinition,
	type ToolInfo,
	type ToolLoadout,
	wrapRegisteredTool,
} from "../extensions/index.ts";
import {
	createCodingToolDefinitions,
	createTaskToolDefinitions,
	createToolDefinition,
	getDefaultToolNames,
	type SessionShell,
	type ShellSessionPolicy,
	TASK_TOOL_NAMES,
	type ToolsOptions,
} from "../tools/index.ts";

import { sameNames } from "./request.ts";

interface CatalogEntry {
	registration: RegisteredTool;
	tool: ExecutableTool;
	implementation: AgentTool;
}

function builtIn(definition: ToolDefinition): RegisteredTool {
	return {
		definition,
		sourceInfo: { path: definition.name, source: "built-in", scope: "temporary", origin: "top-level" },
	};
}

function info({ registration: { definition, sourceInfo } }: CatalogEntry): ToolInfo {
	const { name, description, parameters, promptGuidelines, reachesTools, namespace, annotations } = definition;
	return {
		name,
		description,
		parameters,
		promptGuidelines,
		reachesTools,
		namespace,
		annotations,
		sourceInfo,
		exposure: definition.exposure ?? "direct",
	};
}

export class ToolCatalog {
	private entries = new Map<string, CatalogEntry>();
	private requested: Set<string>;
	private initialized = false;
	private readonly initialActive: string[];
	private readonly restoredPending = new Set<string>();
	private restoreExcluded?: (name: string) => boolean;
	// Explicit discovery and namespace snapshots retain declared metadata through disconnects.
	private readonly discoveryDeclarations = new Map<string, CatalogEntry>();
	private preparedDeclarations: readonly Tool[] = [];
	active: string[] = [];
	callable: AgentTool[] = [];
	hidden: string[] = [];
	hiddenNames: ReadonlySet<string> = new Set();
	snippets: Record<string, string> = {};
	guidelines: Record<string, string[]> = {};
	private callableByName = new Map<string, AgentTool>();
	private readonly builtIns: RegisteredTool[];
	private readonly fold: RegisteredTool;
	private folding: boolean;
	private readonly custom: RegisteredTool[];
	private readonly wrapTool: (tool: AgentTool) => ExecutableTool;
	private readonly runner: ExtensionRunner;

	constructor(
		runner: ExtensionRunner,
		cwd: string,
		backend: SessionShell,
		options: {
			active?: string[];
			/** The `defaultTools` setting resolved against the default tools; undefined keeps them. */
			defaultTools?: (defaults: readonly string[]) => string[] | undefined;
			tools?: readonly ToolDefinition[];
			fold: ToolDefinition;
			folding: boolean;
			builtInOptions?: ToolsOptions;
			shellPolicy: ShellSessionPolicy;
			wrapTool: (tool: AgentTool) => ExecutableTool;
		},
	) {
		this.runner = runner;
		this.wrapTool = options.wrapTool;
		const definitions = [
			...createCodingToolDefinitions(cwd, options.builtInOptions, backend, options.shellPolicy),
			...(["grep", "find", "ls"] as const).map((name) => createToolDefinition(name, cwd, options.builtInOptions)),
			...(options.shellPolicy.tasks ? createTaskToolDefinitions(options.shellPolicy.tasks) : []),
		];
		this.builtIns = definitions.map(builtIn);
		this.fold = builtIn(options.fold);
		this.folding = options.folding;
		this.custom = (options.tools ?? []).map(builtIn);
		const defaults = [
			...getDefaultToolNames(backend),
			options.fold.name,
			...(options.shellPolicy.tasks ? TASK_TOOL_NAMES : []),
		];
		this.requested = new Set(options.active ?? options.defaultTools?.(defaults) ?? defaults);
		this.refresh();
		this.initialActive = this.requestedTools;
	}

	/** Whether the model can call notagent-lite's own `context_fold` tool. */
	get canRecoverFolds(): boolean {
		return this.entries.get("context_fold")?.registration === this.fold && !!this.resolve("context_fold");
	}

	get canRestoreOutputs(): boolean {
		return this.canRecoverFolds && ["read", "bash", "powershell"].some((name) => !!this.resolve(name));
	}
	get requestedTools(): string[] {
		return [...this.requested];
	}

	get declarations(): readonly Tool[] {
		return this.preparedDeclarations;
	}

	setFolding(enabled: boolean): void {
		this.folding = enabled;
		this.refresh();
	}

	refresh(): void {
		const extensions = this.runner.getAllRegisteredTools();
		const winners = new Map(
			[...this.builtIns, this.fold, ...extensions, ...this.custom].map((registration) => [
				registration.definition.name,
				registration,
			]),
		);
		if (!this.folding) winners.delete(this.fold.definition.name);
		const entries = new Map<string, CatalogEntry>();
		for (const [name, registration] of winners) {
			const existing = this.entries.get(name);
			if (existing?.registration === registration) {
				entries.set(name, existing);
				continue;
			}
			const implementation = wrapRegisteredTool(registration, this.runner);
			entries.set(name, { registration, implementation, tool: this.wrapTool(implementation) });
		}
		if (!this.initialized) {
			for (const { definition } of [...extensions, ...this.custom]) {
				const exposure = definition.exposure ?? "direct";
				if (
					definition.name !== this.fold.definition.name &&
					definition.defaultActive !== false &&
					(exposure === "direct" || exposure === "model-only")
				) {
					this.requested.add(definition.name);
				}
			}
			for (const name of this.requested) {
				if (!entries.has(name) && name !== this.fold.definition.name) this.requested.delete(name);
			}
			this.initialized = true;
		}
		this.entries = entries;
		for (const name of this.restoredPending) {
			const definition = this.getDefinition(name);
			if (!definition) continue;
			this.restoredPending.delete(name);
			if (definition.exposure !== "hidden") this.requested.add(name);
		}
		this.prepare();
	}

	setActive(names: readonly string[]): boolean {
		const requested = new Set(
			names.filter((name) => {
				if (this.restoreExcluded?.(name)) return false;
				if (name === this.fold.definition.name) return true;
				const definition = this.getDefinition(name);
				return (definition !== undefined && definition.exposure !== "hidden") || this.discoveryDeclarations.has(name);
			}),
		);
		if (sameNames(requested, this.requested)) return false;
		this.requested = requested;
		for (const name of this.discoveryDeclarations.keys()) {
			if (!requested.has(name)) this.discoveryDeclarations.delete(name);
		}
		this.prepare();
		return true;
	}

	restoreActive(
		recorded: string[],
		mentioned: ReadonlySet<string>,
		modifiers: readonly string[] = [],
		excluded?: (name: string) => boolean,
	): void {
		const builtIns = new Set(this.builtIns.map(({ definition }) => definition.name));
		builtIns.add(this.fold.definition.name);
		// Older transcripts have no recorded selection for the new defaults.
		for (const name of TASK_TOOL_NAMES) builtIns.delete(name);
		const names = new Set([
			...recorded,
			...this.initialActive.filter((name) => !builtIns.has(name) && !mentioned.has(name)),
		]);
		const removed = new Set<string>();
		for (const modifier of modifiers) {
			const name = modifier.slice(1);
			if (modifier.startsWith("+")) {
				names.add(name);
				removed.delete(name);
			} else {
				names.delete(name);
				removed.add(name);
			}
		}
		// Startup and tree hooks can restore their own loadouts, such as tool-search history.
		this.restoreExcluded = (name) => removed.has(name) || (excluded?.(name) ?? false);
		for (const name of names) if (this.restoreExcluded(name)) names.delete(name);
		this.restoredPending.clear();
		for (const name of names)
			if (!this.entries.has(name) && name !== this.fold.definition.name) this.restoredPending.add(name);
		this.setActive([...names]);
	}

	finishRestoration(): void {
		this.restoredPending.clear();
		this.restoreExcluded = undefined;
	}

	getAll(): ToolInfo[] {
		return [...this.entries.values()].map(info);
	}
	getDefinition(name: string): ToolDefinition | undefined {
		return this.entries.get(name)?.registration.definition;
	}
	getCallable(name: string): AgentTool | undefined {
		return this.callableByName.get(name);
	}
	resolve(name: string): ExecutableTool | undefined {
		const entry = this.entries.get(name);
		if (!entry || !this.requested.has(name) || this.hiddenNames.has(name)) return undefined;
		if (entry.registration.definition.exposure === "hidden") return undefined;
		const published = this.discoveryDeclarations.get(name);
		if (published && !isDeepStrictEqual(published.tool.parameters, entry.tool.parameters)) return undefined;
		return entry.tool;
	}

	private loadout?: ToolLoadout;

	directCallError(name: string): string | undefined {
		const loadout = this.loadout;
		if (!loadout) return undefined;
		for (const active of this.active) {
			const registration = this.entries.get(active)?.registration;
			if (!registration?.definition.directCallError) continue;
			try {
				const message = registration.definition.directCallError(name, loadout);
				if (typeof message === "string") return message;
			} catch (error) {
				this.runner.emitError({
					extensionPath: registration.sourceInfo.path,
					event: "direct_call_error",
					error: String(error),
				});
			}
		}
		return undefined;
	}

	private prepare(): void {
		const entries = [...this.entries.values()];
		const exposure = (name: string) => this.getDefinition(name)?.exposure ?? "direct";
		const declared = entries.flatMap((entry) => {
			const name = entry.tool.name;
			if (!this.requested.has(name)) return [];
			const published = this.discoveryDeclarations.get(name);
			if (published) return [published];
			const kind = exposure(name);
			if (kind === "hidden") return [];
			if (kind === "codemode" || kind === "deferred" || entry.registration.definition.namespace) {
				this.discoveryDeclarations.set(name, entry);
			}
			return [entry];
		});
		for (const [name, entry] of this.discoveryDeclarations) {
			if (!this.entries.has(name)) declared.push(entry);
		}
		this.active = declared.map(({ tool }) => tool.name);
		const callable = entries.filter(({ tool: { name } }) => {
			const kind = exposure(name);
			return kind === "codemode" || kind === "deferred" || (kind === "direct" && this.requested.has(name));
		});
		this.callable = callable.map(({ tool }) => tool);
		this.callableByName = new Map(callable.map(({ implementation }) => [implementation.name, implementation]));
		const loadout: ToolLoadout = {
			declared: declared.map(({ tool }) => tool),
			callable: this.callable,
			registered: entries.map(({ tool }) => tool),
			getExposure: (name) => {
				const published = this.discoveryDeclarations.get(name);
				return published ? (published.registration.definition.exposure ?? "direct") : exposure(name);
			},
			getNamespace: (name) => this.getDefinition(name)?.namespace,
			getPromptGuidelines: (name) => this.getDefinition(name)?.promptGuidelines ?? [],
		};
		this.loadout = loadout;
		const descriptions = new Map<string, string>();
		const hidden = new Set<string>();
		for (const {
			registration: { definition, sourceInfo },
		} of declared) {
			try {
				const changes = definition.prepareLoadout?.(loadout);
				for (const [name, description] of Object.entries(changes?.descriptions ?? {}))
					descriptions.set(name, description);
				for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
			} catch (error) {
				this.runner.emitError({ extensionPath: sourceInfo.path, event: "prepare_loadout", error: String(error) });
			}
		}
		this.hiddenNames = hidden;
		this.hidden = [...hidden];
		this.preparedDeclarations = declared.map(({ tool }) => {
			const declaration = toToolDeclaration({ ...tool, description: descriptions.get(tool.name) ?? tool.description });
			// The provider helper clones the schema but retains the sampling configuration by reference.
			if (declaration.constrainedSampling)
				declaration.constrainedSampling = structuredClone(declaration.constrainedSampling);
			return declaration;
		});
		this.snippets = Object.fromEntries(
			declared.map(({ registration: { definition } }) => [definition.name, definition.promptSnippet ?? ""]),
		);
		this.guidelines = Object.fromEntries(
			declared.map(({ registration: { definition } }) => [definition.name, [...(definition.promptGuidelines ?? [])]]),
		);
	}
}
