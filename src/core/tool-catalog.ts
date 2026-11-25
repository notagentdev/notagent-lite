import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Tool } from "@earendil-works/pi-ai";
import {
	type ExtensionRunner,
	type RegisteredTool,
	type ToolDefinition,
	type ToolInfo,
	type ToolLoadout,
	wrapRegisteredTool,
} from "../extensions/index.ts";
import type { ShellBackend } from "../tools/index.ts";
import {
	createCodingToolDefinitions,
	createToolDefinition,
	getDefaultToolNames,
	type ToolsOptions,
} from "../tools/index.ts";

interface CatalogEntry {
	registration: RegisteredTool;
	tool: AgentTool;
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
	private known = new Set<string>();
	declarations: Tool[] = [];
	active: string[] = [];
	callable: AgentTool[] = [];
	hidden: string[] = [];
	snippets: Record<string, string> = {};
	guidelines: Record<string, string[]> = {};
	private callableByName = new Map<string, AgentTool>();
	private readonly builtIns: RegisteredTool[];
	private readonly fold: RegisteredTool;
	private folding: boolean;
	private readonly custom: RegisteredTool[];
	private readonly wrapTool: (tool: AgentTool) => AgentTool;
	private readonly runner: ExtensionRunner;

	constructor(
		runner: ExtensionRunner,
		cwd: string,
		backend: ShellBackend,
		options: {
			active?: string[];
			tools?: readonly ToolDefinition[];
			fold: ToolDefinition;
			folding: boolean;
			builtInOptions?: ToolsOptions;
			wrapTool: (tool: AgentTool) => AgentTool;
		},
	) {
		this.runner = runner;
		this.wrapTool = options.wrapTool;
		const definitions = [
			...createCodingToolDefinitions(cwd, options.builtInOptions, backend),
			...(["grep", "find", "ls"] as const).map((name) => createToolDefinition(name, cwd, options.builtInOptions)),
		];
		this.builtIns = definitions.map(builtIn);
		this.fold = builtIn(options.fold);
		this.folding = options.folding;
		this.custom = (options.tools ?? []).map(builtIn);
		this.requested = new Set(options.active ?? [...getDefaultToolNames(backend), options.fold.name]);
		this.refresh();
	}

	get requestedTools(): string[] {
		return [...this.requested];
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
			entries.set(
				name,
				existing?.registration === registration
					? existing
					: {
							registration,
							tool: this.wrapTool(wrapRegisteredTool(registration, this.runner)),
						},
			);
		}
		for (const { definition } of [...extensions, ...this.custom]) {
			const exposure = definition.exposure ?? "direct";
			if (
				definition.name !== this.fold.definition.name &&
				!this.known.has(definition.name) &&
				definition.defaultActive !== false &&
				(exposure === "direct" || exposure === "model-only")
			)
				this.requested.add(definition.name);
		}
		this.known = new Set(entries.keys());
		this.entries = entries;
		this.prepare();
	}

	setActive(names: readonly string[]): boolean {
		const requested = new Set(
			names.filter((name) => {
				if (name === this.fold.definition.name) return true;
				const definition = this.getDefinition(name);
				return (
					definition &&
					(definition.exposure === undefined ||
						definition.exposure === "direct" ||
						definition.exposure === "model-only")
				);
			}),
		);
		if (requested.size === this.requested.size && [...requested].every((name) => this.requested.has(name)))
			return false;
		this.requested = requested;
		this.prepare();
		return true;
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
	resolve(name: string): AgentTool | undefined {
		const entry = this.entries.get(name);
		const exposure = entry?.registration.definition.exposure ?? "direct";
		return exposure === "direct" || exposure === "model-only" ? entry?.tool : undefined;
	}

	private prepare(): void {
		const entries = [...this.entries.values()];
		const exposure = (name: string) => this.getDefinition(name)?.exposure ?? "direct";
		const declared = entries.filter(
			({ tool }) => this.requested.has(tool.name) && ["direct", "model-only"].includes(exposure(tool.name)),
		);
		this.active = declared.map(({ tool }) => tool.name);
		this.callable = entries.flatMap(({ tool }) => {
			const kind = exposure(tool.name);
			return kind === "codemode" || kind === "deferred" || (kind === "direct" && this.requested.has(tool.name))
				? [tool]
				: [];
		});
		this.callableByName = new Map(this.callable.map((tool) => [tool.name, tool]));
		const loadout: ToolLoadout = {
			declared: declared.map(({ tool }) => tool),
			callable: this.callable,
			registered: entries.map(({ tool }) => tool),
			getExposure: exposure,
			getNamespace: (name) => this.getDefinition(name)?.namespace,
			getPromptGuidelines: (name) => this.getDefinition(name)?.promptGuidelines ?? [],
		};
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
		this.hidden = [...hidden];
		this.declarations = declared.flatMap(({ tool: { name, description, parameters, constrainedSampling } }) =>
			hidden.has(name)
				? []
				: [{ name, description: descriptions.get(name) ?? description, parameters, constrainedSampling }],
		);
		this.snippets = Object.fromEntries(
			declared.map(({ registration: { definition } }) => [definition.name, definition.promptSnippet ?? ""]),
		);
		this.guidelines = Object.fromEntries(
			declared.map(({ registration: { definition } }) => [definition.name, [...(definition.promptGuidelines ?? [])]]),
		);
	}
}
