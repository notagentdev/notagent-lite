import { join, resolve } from "node:path";
import {
	getAgentDir,
	getAgentPaths,
	getProjectPaths,
	type PackageSource,
	type SettingsManagerContract,
} from "../config/index.ts";
import { isRecord } from "./files.ts";
import {
	discoverPackageResources,
	filteredResources,
	type ManifestOptions,
	type PackageResource,
	type PackageScope,
	readPackageFilter,
} from "./manifest.ts";
import { type PackageSourceSpec, parsePackageSource } from "./source.ts";
import {
	deletePackage,
	type InstalledPackage,
	installedPackage,
	type NpmOptions,
	stagePackage,
	withPackageLock,
} from "./store.ts";

export const PACKAGE_HELP =
	"npm lifecycle scripts are disabled by default. Set allowPackageScripts to true in global settings.json to enable them.";

export interface PackageManagerOptions {
	cwd: string;
	agentDir?: string;
	settingsManager: SettingsManagerContract;
	offline?: boolean;
	onProgress?: (event: PackageProgressEvent) => void;
}

type PackageAction = "install" | "remove" | "update" | "list";
type PackageStatus = "installed" | "removed" | "updated" | "unchanged" | "offline" | "not-configured" | "error";

export interface PackageProgressEvent {
	type: "start" | "complete" | "error";
	action: PackageAction;
	source?: string;
	scope?: PackageScope;
	message?: string;
}

export interface PackageOperationResult {
	source: string;
	scope: PackageScope;
	status: PackageStatus;
	installedPath?: string;
	revision?: string;
	message?: string;
}

export interface PackageDiagnostic {
	source?: string;
	scope?: PackageScope;
	message: string;
}

export interface ConfiguredPackage {
	source: string;
	scope: PackageScope;
	filtered: boolean;
	installedPath?: string;
	revision?: string;
}

export interface PackageListResult {
	packages: ConfiguredPackage[];
	diagnostics: PackageDiagnostic[];
}

export interface PackageUpdateResult {
	results: PackageOperationResult[];
	diagnostics: PackageDiagnostic[];
}

export interface PackageResolution {
	resources: PackageResource[];
	diagnostics: PackageDiagnostic[];
}

interface Declaration {
	spec: PackageSourceSpec;
	options: ManifestOptions;
	filtered: boolean;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function installationFields(pkg: InstalledPackage | undefined) {
	return { installedPath: pkg?.path, revision: pkg?.revision };
}

export class PackageManager {
	private readonly cwd: string;
	private readonly settings: SettingsManagerContract;
	private readonly baseDirs: Record<PackageScope, string>;
	private readonly offline: boolean;
	private readonly onProgress: PackageManagerOptions["onProgress"];

	constructor(options: PackageManagerOptions) {
		this.cwd = resolve(options.cwd);
		this.settings = options.settingsManager;
		this.baseDirs = {
			user: getAgentPaths(resolve(options.agentDir ?? getAgentDir({ cwd: this.cwd }))).dir,
			project: getProjectPaths(this.cwd).dir,
		};
		this.offline = options.offline === true;
		this.onProgress = options.onProgress;
	}

	private root(scope: PackageScope): string {
		return join(this.baseDirs[scope], "packages");
	}

	private assertTrusted(scope: PackageScope): void {
		if (scope === "project" && !this.settings.isProjectTrusted())
			throw new Error("Project packages require a trusted project");
	}

	private packages(scope: PackageScope): PackageSource[] {
		const settings = scope === "user" ? this.settings.getGlobalSettings() : this.settings.getProjectSettings();
		const packages = settings.packages ?? [];
		if (!Array.isArray(packages)) throw new Error("The packages setting must be an array");
		return packages;
	}

	private sourceOf(entry: unknown): string | undefined {
		const source = isRecord(entry) ? entry.source : entry;
		return typeof source === "string" ? source : undefined;
	}

	private matchingSource(entry: unknown, scope: PackageScope, identity: string): boolean {
		const source = this.sourceOf(entry);
		if (source === undefined) return false;
		try {
			return parsePackageSource(source, this.baseDirs[scope]).identity === identity;
		} catch {
			// Preserve invalid declarations. list and resolveAll report them with their scope.
			return false;
		}
	}

	private declarations(scope: PackageScope, diagnostics: PackageDiagnostic[]): Declaration[] {
		const declarations: Declaration[] = [];
		let entries: PackageSource[];
		try {
			entries = this.packages(scope);
		} catch (error) {
			diagnostics.push({ scope, message: errorMessage(error) });
			return declarations;
		}
		for (const entry of entries) {
			let source: string | undefined;
			try {
				source = this.sourceOf(entry);
				if (source === undefined) throw new Error("Expected a string source for the package");
				const spec = parsePackageSource(source, this.baseDirs[scope]);
				const filter = typeof entry === "string" ? {} : readPackageFilter(entry);
				declarations.push({ spec, options: { ...filter, source, scope }, filtered: typeof entry !== "string" });
			} catch (error) {
				diagnostics.push({ source, scope, message: errorMessage(error) });
			}
		}
		return declarations;
	}

	private async save(scope: PackageScope, packages: PackageSource[]): Promise<void> {
		this.assertTrusted(scope);
		if (scope === "project") this.settings.setProjectPackages(packages);
		else this.settings.setPackages(packages);
		await this.settings.flush();
	}

	private npmOptions(): NpmOptions {
		return { scripts: this.allowScripts(), command: this.settings.getNpmCommand() };
	}

	private allowScripts(): boolean {
		const settings = this.settings.getGlobalSettings();
		return "allowPackageScripts" in settings && settings.allowPackageScripts === true;
	}

	private async withScope<T>(
		scope: PackageScope,
		action: (root: string, assertHeld: () => Promise<void>) => Promise<T>,
	): Promise<T> {
		this.assertTrusted(scope);
		const root = this.root(scope);
		return withPackageLock(root, async (assertHeld) => {
			await this.settings.reload();
			await this.settings.flush();
			this.assertTrusted(scope);
			return action(root, assertHeld);
		});
	}

	private async operate(
		action: Exclude<PackageAction, "list">,
		source: string,
		scope: PackageScope,
		run: () => Promise<Omit<PackageOperationResult, "source" | "scope">>,
	): Promise<PackageOperationResult> {
		const event = { action, source, scope };
		this.onProgress?.({ ...event, type: "start" });
		let result: Omit<PackageOperationResult, "source" | "scope">;
		try {
			result = await run();
		} catch (error) {
			result = { status: "error", message: errorMessage(error) };
		}
		this.onProgress?.({ ...event, type: result.status === "error" ? "error" : "complete", message: result.message });
		return { source, scope, ...result };
	}

	install(source: string, options: { local?: boolean } = {}): Promise<PackageOperationResult> {
		const scope = options.local ? "project" : "user";
		return this.operate("install", source, scope, async () => {
			const spec = parsePackageSource(source, this.cwd);
			return this.withScope(scope, async (root, assertHeld) => {
				const packages = this.packages(scope);
				const existing = packages.findIndex((entry) => this.matchingSource(entry, scope, spec.identity));
				const declared = packages[existing];
				const replacement =
					typeof declared === "object" && declared !== null ? { ...declared, source: spec.source } : spec.source;
				const next = packages.filter(
					(entry, index) => index === existing || !this.matchingSource(entry, scope, spec.identity),
				);
				if (existing < 0) next.push(replacement);
				else next[existing] = replacement;
				const changed = JSON.stringify(next) !== JSON.stringify(packages);
				const persist = async () => {
					await assertHeld();
					if (changed) await this.save(scope, next);
				};
				const installed = await installedPackage(root, spec);
				if (installed) {
					await persist();
					return { status: changed ? "installed" : "unchanged", ...installationFields(installed) };
				}
				if (spec.kind === "local") throw new Error(`Package path is missing: ${spec.path}`);
				if (this.offline) return { status: "offline", message: "Offline mode skipped installation" };
				const staged = await stagePackage(root, spec, this.npmOptions(), persist, undefined, assertHeld);
				return { status: "installed", ...installationFields(staged) };
			});
		});
	}

	remove(source: string, options: { local?: boolean } = {}): Promise<PackageOperationResult> {
		const scope = options.local ? "project" : "user";
		return this.operate("remove", source, scope, async () => {
			const spec = parsePackageSource(source, this.cwd);
			return this.withScope(scope, async (root, assertHeld) => {
				const packages = this.packages(scope);
				const remaining = packages.filter((entry) => !this.matchingSource(entry, scope, spec.identity));
				if (remaining.length === packages.length) {
					// Complete disk cleanup if an earlier removal committed settings before interruption.
					await deletePackage(root, spec, () => Promise.resolve(), assertHeld);
					return { status: "not-configured" };
				}
				await deletePackage(root, spec, () => this.save(scope, remaining), assertHeld);
				return { status: "removed" };
			});
		});
	}

	async list(): Promise<PackageListResult> {
		this.onProgress?.({ action: "list", type: "start" });
		const diagnostics: PackageDiagnostic[] = [];
		const packages: ConfiguredPackage[] = [];
		try {
			await this.settings.reload();
			await this.settings.flush();
		} catch (error) {
			diagnostics.push({ message: errorMessage(error) });
		}
		for (const scope of this.scopes()) {
			for (const { spec, options, filtered } of this.declarations(scope, diagnostics)) {
				const entry = { source: options.source, scope, filtered };
				try {
					const installed = await installedPackage(this.root(scope), spec);
					packages.push({ ...entry, ...installationFields(installed) });
				} catch (error) {
					packages.push(entry);
					diagnostics.push({ source: options.source, scope, message: errorMessage(error) });
				}
			}
		}
		this.onProgress?.({ action: "list", type: "complete" });
		return { packages, diagnostics };
	}

	private scopes(): PackageScope[] {
		return this.settings.isProjectTrusted() ? ["user", "project"] : ["user"];
	}

	async update(source?: string): Promise<PackageUpdateResult> {
		const diagnostics: PackageDiagnostic[] = [];
		const results: PackageOperationResult[] = [];
		let identity: string | undefined;
		try {
			if (source !== undefined) identity = parsePackageSource(source, this.cwd).identity;
			await this.settings.reload();
			await this.settings.flush();
		} catch (error) {
			return { results, diagnostics: [{ source, message: errorMessage(error) }] };
		}
		for (const scope of this.scopes()) {
			for (const declaration of this.declarations(scope, diagnostics)) {
				if (identity !== undefined && declaration.spec.identity !== identity) continue;
				results.push(await this.updateDeclaration(declaration));
			}
		}
		if (identity !== undefined && !results.length) diagnostics.push({ source, message: "Package is not configured" });
		return { results, diagnostics };
	}

	private updateDeclaration({ spec, options }: Declaration): Promise<PackageOperationResult> {
		const { source, scope } = options;
		return this.operate("update", source, scope, async () =>
			this.withScope(scope, async (root, assertHeld) => {
				if (!this.packages(scope).some((entry) => this.sourceOf(entry) === source)) return { status: "not-configured" };
				const before = await installedPackage(root, spec);
				if (spec.kind === "local") {
					if (!before) throw new Error(`Package path is missing: ${spec.path}`);
					return { status: "unchanged", ...installationFields(before) };
				}
				if (this.offline)
					return { status: "offline", ...installationFields(before), message: "Offline mode skipped update" };
				const installed = await stagePackage(
					root,
					spec,
					this.npmOptions(),
					() => Promise.resolve(),
					before,
					assertHeld,
				);
				return {
					status: before?.revision === installed.revision ? "unchanged" : "updated",
					...installationFields(installed),
				};
			}),
		);
	}

	async resolveAll({ projectTrusted = false }: { projectTrusted?: boolean } = {}): Promise<PackageResolution> {
		const resources: PackageResource[] = [];
		const diagnostics: PackageDiagnostic[] = [];
		const personal = this.resolutionDeclarations("user", diagnostics);
		const project =
			projectTrusted && this.settings.isProjectTrusted()
				? this.resolutionDeclarations("project", diagnostics)
				: new Map<string, Declaration>();
		const seen = new Map<PackageResource["kind"], Set<string>>();
		const resolveDeclaration = async ({ spec, options }: Declaration, delta?: Declaration) => {
			try {
				const installed = await installedPackage(this.root(options.scope), spec);
				if (!installed) throw new Error("Configured package is missing");
				const discovered = await discoverPackageResources(installed.path, spec.kind === "local");
				for (const resource of filteredResources(discovered, options, delta?.options)) {
					const paths = seen.get(resource.kind) ?? new Set<string>();
					seen.set(resource.kind, paths);
					const key = process.platform === "win32" ? resource.path.toLowerCase() : resource.path;
					if (paths.has(key)) continue;
					paths.add(key);
					resources.push(resource);
				}
			} catch (error) {
				diagnostics.push({ source: options.source, scope: options.scope, message: errorMessage(error) });
			}
		};
		for (const [identity, declaration] of project) {
			const base = personal.get(identity);
			if (base && declaration.options.autoload === false) await resolveDeclaration(base, declaration);
			else await resolveDeclaration(declaration);
			personal.delete(identity);
		}
		for (const declaration of personal.values()) await resolveDeclaration(declaration);
		return { resources, diagnostics };
	}

	private resolutionDeclarations(scope: PackageScope, diagnostics: PackageDiagnostic[]): Map<string, Declaration> {
		const byIdentity = new Map<string, Declaration>();
		for (const declaration of this.declarations(scope, diagnostics)) {
			if (!byIdentity.has(declaration.spec.identity)) byIdentity.set(declaration.spec.identity, declaration);
		}
		return byIdentity;
	}
}
