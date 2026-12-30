import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, normalize, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS } from "@earendil-works/pi-ai/utils/retry";
import type { ScrollViewScrollbar, TerminalCapabilities, WheelScrollLines } from "@notagent-lite/tui";
import { writeFileAtomic } from "../fs/index.ts";
import { type ExperimentalFeature, isExperimentalFeature, resolveExperimental } from "./experimental.ts";
import { formatJson, isRecord, linkedFile, parseJsonObject, readOptionalFile, withFileLock } from "./files.ts";
import { blankComments, updateJsonText } from "./json-text.ts";
import { expandHome, getAgentDir, getAgentPaths, getProjectPaths } from "./paths.ts";
import { removeInvalidSettings, validateSettings } from "./settings-validation.ts";
import type {
	CacheWarmingMode,
	ClaudeHookSettings,
	CodemodeSettings,
	CompactionModelOverride,
	DefaultProjectTrust,
	FullscreenExitOutput,
	HistorySettings,
	MermaidRenderingMode,
	NotificationSettings,
	PackageSource,
	QuietStartup,
	SessionShareDestination,
	Settings,
	SettingsError,
	SettingsManager as SettingsManagerContract,
	SettingsManagerCreateOptions,
	SettingsScope,
	SettingsStorage,
	ThinkingBudgetsSettings,
	TransportSetting,
	TuiMode,
	WarningSettings,
} from "./types.ts";

interface StoredSettings extends Settings {
	lastChangelogVersion?: string;
	extensionChangelogVersions?: Record<string, string>;
	sessionShareDestination?: SessionShareDestination;
	cacheWarming?: CacheWarmingMode;
	collapseChangelog?: boolean;
	enableInstallTelemetry?: boolean;
	enableAnalytics?: boolean;
	trackingId?: string;
}

const DEFAULT_TOOL_NAMES: readonly string[] = Object.freeze(["read", "bash", "edit", "write"]);

function isToolModifier(entry: unknown): boolean {
	return typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-"));
}

/** Plain names replace `defaults`; then `+name` adds and `-name` removes a tool, in list order. */
function resolveTools(entries: string[], defaults: readonly string[]): string[] {
	const plain = entries.filter((entry) => !isToolModifier(entry));
	const tools = new Set(plain.length || !entries.length ? plain : defaults);
	for (const entry of entries) {
		const name = entry.slice(1);
		if (entry.startsWith("+") && name) tools.add(name);
		if (entry.startsWith("-")) tools.delete(name);
	}
	return [...tools];
}

function mergeObjects(base: Record<string, unknown>, overlay: Record<string, unknown>, removeUndefined: boolean) {
	const merged = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		if (value === undefined) {
			if (removeUndefined) delete merged[key];
			continue;
		}
		const previous = Object.hasOwn(base, key) ? base[key] : undefined;
		const next = isRecord(value) ? mergeObjects(isRecord(previous) ? previous : {}, value, removeUndefined) : value;
		// JSON member names are data, including "__proto__".
		Object.defineProperty(merged, key, { value: next, configurable: true, enumerable: true, writable: true });
	}
	return merged;
}

function mergeLayers(base: StoredSettings, overlay: StoredSettings): StoredSettings {
	const merged = mergeObjects({ ...base }, { ...overlay }, false);
	if (
		Array.isArray(base.defaultTools) &&
		Array.isArray(overlay.defaultTools) &&
		overlay.defaultTools.length &&
		overlay.defaultTools.every(isToolModifier)
	) {
		// An explicit empty list clears the built-in defaults before modifiers apply.
		merged.defaultTools = base.defaultTools.length
			? [...base.defaultTools, ...overlay.defaultTools]
			: resolveTools(overlay.defaultTools, []);
	}
	return merged;
}

function parseSettings(content: string | undefined): StoredSettings {
	if (content === undefined) return {};
	const data = parseJsonObject(blankComments(content));
	if (!Object.hasOwn(data, "steeringMode") && Object.hasOwn(data, "queueMode")) {
		data.steeringMode = data.queueMode;
		delete data.queueMode;
	}
	if (!Object.hasOwn(data, "transport") && typeof data.websockets === "boolean") {
		data.transport = data.websockets ? "websocket" : "sse";
		delete data.websockets;
	}
	if (isRecord(data.skills)) {
		const dirs = data.skills.customDirectories;
		data.enableSkillCommands ??= data.skills.enableSkillCommands;
		if (dirs === undefined || (Array.isArray(dirs) && !dirs.length)) delete data.skills;
		else data.skills = dirs;
	}
	if (isRecord(data.retry) && typeof data.retry.maxDelayMs === "number") {
		const provider = data.retry.provider;
		const maxDelayMs = data.retry.maxDelayMs;
		if (provider === undefined || (isRecord(provider) && provider.maxRetryDelayMs === undefined)) {
			data.retry.provider = { ...provider, maxRetryDelayMs: maxDelayMs };
		}
		delete data.retry.maxDelayMs;
	}
	return data;
}

type UpdateSettings = (current: StoredSettings) => StoredSettings;
interface Backend {
	path?: string;
	read(): string | undefined | Promise<string | undefined>;
	write(update: (current: string | undefined) => string): void | Promise<void>;
}

function fileBackend(path: string): Backend {
	return {
		path,
		read: () => readOptionalFile(path),
		async write(update) {
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			const file = await linkedFile(path);
			await withFileLock(file, async (beforeRename) => {
				const next = update(await readOptionalFile(file));
				await writeFileAtomic(file, next, { mode: 0o600, beforeRename });
			});
		},
	};
}

function readStorage(storage: SettingsStorage, scope: SettingsScope): string | undefined {
	let text: string | undefined;
	storage.withLock(scope, (current) => {
		text = current;
		return undefined;
	});
	return text;
}

function parseTimeout(value: unknown, name: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && value.trim().toLowerCase() === "disabled") return 0;
	const ms = typeof value === "string" && value.trim() ? Number(value) : value;
	if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) return Math.floor(ms);
	throw new Error(`Invalid ${name} setting: ${String(value)}`);
}

export class SettingsManager implements SettingsManagerContract {
	static readonly codemodeDefaults: Readonly<Required<CodemodeSettings>> = Object.freeze({
		mode: "on",
		inlineBudget: 0,
	});

	private readonly backends: Record<SettingsScope, Backend>;
	private readonly snapshots: Record<SettingsScope, StoredSettings> = { global: {}, project: {} };
	private readonly pending: Record<SettingsScope, Set<UpdateSettings>> = { global: new Set(), project: new Set() };
	private readonly errors: SettingsError[] = [];
	private readonly writeFailures = new Set<Error>();
	private readonly saveErrorListeners = new Set<(error: Error) => void>();
	private readonly flushes = new Map<Promise<void>, Promise<void>>();
	private queue: Promise<void> = Promise.resolve();
	private readonly overrides: StoredSettings[] = [];
	private settings: StoredSettings = {};
	private projectTrusted: boolean;
	private trustRevision = 0;

	private constructor(backends: Record<SettingsScope, Backend>, options: SettingsManagerCreateOptions) {
		this.backends = backends;
		this.projectTrusted = options.projectTrusted === true;
	}

	/** Load the file-backed layers. Project settings are disabled until trust is granted. */
	static async create(cwd: string, agentDir = getAgentDir(), options: SettingsManagerCreateOptions = {}) {
		const manager = new SettingsManager(
			{
				global: fileBackend(getAgentPaths(resolve(agentDir)).settings),
				project: fileBackend(getProjectPaths(resolve(cwd)).settings),
			},
			options,
		);
		await manager.reload();
		return manager;
	}

	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const backend = (scope: SettingsScope): Backend => ({
			read: () => readStorage(storage, scope),
			write: (update) => storage.withLock(scope, update),
		});
		const manager = new SettingsManager({ global: backend("global"), project: backend("project") }, options);
		for (const scope of ["global", "project"] as const) {
			if (scope === "project" && !manager.projectTrusted) continue;
			try {
				manager.snapshots[scope] = manager.parseLayer(scope, readStorage(storage, scope));
			} catch (error) {
				manager.recordError("load", scope, error);
			}
		}
		manager.refreshSettings();
		return manager;
	}

	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const values: Partial<Record<SettingsScope, string>> = { global: formatJson(settings) };
		return SettingsManager.fromStorage(
			{
				withLock(scope, update) {
					const next = update(values[scope]);
					if (next !== undefined) values[scope] = next;
				},
			},
			options,
		);
	}

	private recordError(operation: "load" | "save", scope: SettingsScope, cause: unknown): void {
		const path = this.backends[scope].path;
		const detail = cause instanceof Error ? cause.message : String(cause);
		const location = path && !detail.includes(path) ? ` (${path})` : "";
		const error = new Error(`Unable to ${operation} ${scope} settings${location}: ${detail}`, { cause });
		this.errors.push({ scope, path, error });
		if (operation === "save") {
			this.writeFailures.add(error);
			for (const listener of this.saveErrorListeners) listener(error);
		}
	}

	private enqueue(operation: "load" | "save", scope: SettingsScope, action: () => Promise<void>): void {
		this.queue = this.queue.then(action).catch((error) => this.recordError(operation, scope, error));
	}

	private scopeSettings(scope: SettingsScope): StoredSettings {
		let snapshot = this.snapshots[scope];
		for (const update of this.pending[scope]) snapshot = update(snapshot);
		return snapshot;
	}

	private refreshSettings(): void {
		const global = this.scopeSettings("global");
		const project = this.projectTrusted ? { ...this.scopeSettings("project") } : {};
		delete project.contextFolding;
		delete project.automaticFolding;
		this.settings = this.overrides.reduce(mergeLayers, mergeLayers(global, project));
	}

	private update(scope: SettingsScope, patch: StoredSettings): void {
		const changes = structuredClone(patch);
		this.change(scope, (settings) => mergeObjects({ ...settings }, { ...changes }, true));
	}

	private change(scope: SettingsScope, update: UpdateSettings): void {
		if (scope === "project" && !this.projectTrusted) {
			this.recordError("save", scope, new Error("Project settings require a trusted project"));
			return;
		}
		try {
			validateSettings({ ...update(this.scopeSettings(scope)) });
		} catch (error) {
			this.recordError("save", scope, error);
			return;
		}
		const revision = this.trustRevision;
		this.pending[scope].add(update);
		this.refreshSettings();
		this.enqueue("save", scope, async () => {
			try {
				let saved: StoredSettings | undefined;
				await this.backends[scope].write((content) => {
					if (scope === "project" && revision !== this.trustRevision) {
						throw new Error("Project trust changed before the settings write");
					}
					saved = update(parseSettings(content));
					validateSettings({ ...saved });
					return content === undefined ? formatJson(saved) : updateJsonText(content, saved);
				});
				if (saved && (scope === "global" || revision === this.trustRevision)) this.snapshots[scope] = saved;
			} finally {
				this.pending[scope].delete(update);
				this.refreshSettings();
			}
		});
	}

	private parseLayer(scope: SettingsScope, content: string | undefined): StoredSettings {
		const snapshot = parseSettings(content);
		const path = this.backends[scope].path;
		const location = `${scope} settings${path ? ` (${path})` : ""}`;
		for (const name of removeInvalidSettings(snapshot)) {
			const setting = name.replace(/[.[].*$/, "");
			const detail = `unexpected value or type${name === setting ? "" : ` at ${name}`}`;
			const error = new Error(`Ignoring part of ${location}: Invalid ${setting} setting: ${detail}`);
			this.errors.push({ scope, path, error });
		}
		for (const name of Object.keys(snapshot.experimental ?? {})) {
			if (isExperimentalFeature(name)) continue;
			const error = new Error(`Ignoring unknown experimental.${name} in ${scope} settings${path ? ` (${path})` : ""}`);
			this.errors.push({ scope, path, error });
		}
		return snapshot;
	}

	private async load(scope: SettingsScope, revision: number): Promise<void> {
		if (scope === "project" && (!this.projectTrusted || revision !== this.trustRevision)) return;
		const content = await this.backends[scope].read();
		if (scope === "global" || revision === this.trustRevision) {
			this.snapshots[scope] = this.parseLayer(scope, content);
			this.refreshSettings();
		}
	}

	getSettings(): Settings {
		return structuredClone(this.settings);
	}

	getExperimentalSettings() {
		return resolveExperimental(this.settings.experimental);
	}

	setExperimentalFeature(name: ExperimentalFeature, enabled: boolean): void {
		const scope =
			this.projectTrusted && Object.hasOwn(this.snapshots.project.experimental ?? {}, name) ? "project" : "global";
		this.update(scope, { experimental: { [name]: enabled } });
	}

	getCodemodeSettings(): Required<NonNullable<Settings["codemode"]>> {
		const { mode, inlineBudget } = SettingsManager.codemodeDefaults;
		return {
			mode: this.settings.codemode?.mode ?? mode,
			inlineBudget: this.settings.codemode?.inlineBudget ?? inlineBudget,
		};
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.scopeSettings("global"));
	}

	getProjectSettings(): Settings {
		return this.projectTrusted ? structuredClone(this.scopeSettings("project")) : {};
	}

	isProjectTrusted(): boolean {
		return this.projectTrusted;
	}

	setProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) return;
		this.projectTrusted = trusted;
		const revision = ++this.trustRevision;
		this.snapshots.project = {};
		this.pending.project.clear();
		this.refreshSettings();
		if (trusted) this.enqueue("load", "project", () => this.load("project", revision));
	}

	async reload(): Promise<void> {
		const revision = this.trustRevision;
		this.enqueue("load", "global", () => this.load("global", revision));
		if (this.projectTrusted) this.enqueue("load", "project", () => this.load("project", revision));
		await this.queue;
	}

	applyOverrides(overrides: Partial<Settings>): void {
		validateSettings({ ...overrides });
		this.overrides.push(structuredClone(overrides));
		this.refreshSettings();
	}

	flush(): Promise<void> {
		const tail = this.queue;
		const current = this.flushes.get(tail);
		if (current) return current;

		const flush = tail.then(() => {
			const failures = [...this.writeFailures];
			if (failures.length) {
				const remaining = this.errors.filter(({ error }) => !this.writeFailures.has(error));
				this.errors.splice(0, this.errors.length, ...remaining);
				this.writeFailures.clear();
			}
			if (failures.length === 1) throw failures[0];
			if (failures.length) throw new AggregateError(failures, "Settings operations failed");
		});
		this.flushes.set(tail, flush);
		const settled = () => this.flushes.delete(tail);
		void flush.then(settled, settled);
		return flush;
	}

	onSaveError(listener: (error: Error) => void): () => void {
		this.saveErrorListeners.add(listener);
		return () => this.saveErrorListeners.delete(listener);
	}

	drainErrors(): SettingsError[] {
		return this.errors.splice(0);
	}

	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}

	setLastChangelogVersion(version: string): void {
		this.update("global", { lastChangelogVersion: version });
	}

	getExtensionChangelogVersion(key: string): string | undefined {
		const versions = this.settings.extensionChangelogVersions;
		return versions && Object.hasOwn(versions, key) ? versions[key] : undefined;
	}

	setExtensionChangelogVersion(key: string, version: string): void {
		this.update("global", { extensionChangelogVersions: { [key]: version } });
	}

	getSessionDir(): string | undefined {
		const value = this.settings.sessionDir;
		return value ? normalize(expandHome(value)) : value;
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.update("global", { defaultProvider: provider, defaultModel: modelId });
	}

	getThemeSetting(): string | undefined {
		return typeof this.settings.theme === "string" ? this.settings.theme : undefined;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		return this.settings.modelThinkingLevels?.[`${provider}/${modelId}`];
	}

	getAllModelThinkingLevels(): Record<string, ThinkingLevel> {
		return { ...this.settings.modelThinkingLevels };
	}

	setModelThinkingLevel(provider: string, modelId: string, level: ThinkingLevel): void {
		this.update("global", { modelThinkingLevels: { [`${provider}/${modelId}`]: level } });
	}

	removeModelThinkingLevel(provider: string, modelId: string): void {
		const key = `${provider}/${modelId}`;
		this.change("global", (settings) => {
			if (!settings.modelThinkingLevels || !Object.hasOwn(settings.modelThinkingLevels, key)) return settings;
			const modelThinkingLevels = { ...settings.modelThinkingLevels };
			delete modelThinkingLevels[key];
			const next: StoredSettings = { ...settings, modelThinkingLevels };
			if (!Object.keys(modelThinkingLevels).length) delete next.modelThinkingLevels;
			return next;
		});
	}

	getSessionShareDestination(): SessionShareDestination {
		const value = this.settings.sessionShareDestination;
		return value === "gist" || value === "radius" ? value : "auto";
	}

	private getCompactionTokenSetting(
		field: keyof CompactionModelOverride,
		fallback: number,
		model?: Pick<Model<string>, "provider" | "id">,
	): number {
		const compaction = this.settings.compaction;
		const ordinary = compaction?.[field];
		const key = model && `${model.provider}/${model.id}`;
		const override = key === undefined ? undefined : compaction?.modelOverrides?.[key];
		if (override !== undefined && !isRecord(override)) throw new Error(`Invalid compaction override for ${key}`);
		const validated = (count: unknown): number | undefined => {
			if (count === undefined) return undefined;
			if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
				throw new Error(`Invalid compaction.${field}: expected a non-negative safe integer`);
			}
			return count;
		};
		const defaultCount = validated(ordinary);
		return validated(override?.[field]) ?? defaultCount ?? fallback;
	}

	getCompactionReserveTokens(model?: Pick<Model<string>, "provider" | "id">): number {
		return this.getCompactionTokenSetting("reserveTokens", 16384, model);
	}

	getCompactionKeepRecentTokens(model?: Pick<Model<string>, "provider" | "id">): number {
		return this.getCompactionTokenSetting("keepRecentTokens", 20000, model);
	}

	getCompactionSettings(model?: Pick<Model<string>, "provider" | "id">) {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(model),
			keepRecentTokens: this.getCompactionKeepRecentTokens(model),
		};
	}

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? 16384,
			skipPrompt: this.getBranchSummarySkipPrompt(),
		};
	}

	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } {
		const retry = this.settings.retry;
		return {
			enabled: this.getRetryEnabled(),
			maxRetries: retry?.maxRetries ?? 3,
			baseDelayMs: retry?.baseDelayMs ?? 2000,
			maxAgentDelayMs: retry?.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		};
	}

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		const retry = this.settings.retry?.provider;
		return {
			timeoutMs: retry?.timeoutMs,
			maxRetries: retry?.maxRetries,
			maxRetryDelayMs: retry?.maxRetryDelayMs ?? 60_000,
		};
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeout(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? 300_000;
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		this.update("global", { httpIdleTimeoutMs: parseTimeout(timeoutMs, "httpIdleTimeoutMs") });
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeout(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getCacheWarmingMode(): CacheWarmingMode {
		const value = this.scopeSettings("global").cacheWarming;
		return value === "off" || value === "streaming" ? value : "idle";
	}

	getExternalEditorCommand(): string {
		const configured = this.settings.externalEditor;
		if (typeof configured === "string" && configured.trim()) return configured;
		return process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "nano");
	}

	getShellPath(): string | undefined {
		const value = this.settings.shellPath;
		return value ? normalize(expandHome(value)) : value;
	}

	getQuietStartup(): QuietStartup {
		const value = this.settings.quietStartup;
		return value === true || value === "header" ? value : false;
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.scopeSettings("global").defaultProjectTrust;
		return value === "always" || value === "never" ? value : "ask";
	}

	getTrackingId(): string | undefined {
		return this.settings.trackingId;
	}

	setEnableAnalytics(enabled: boolean): void {
		const trackingId = enabled ? randomUUID() : undefined;
		this.change("global", (settings) => ({
			...settings,
			enableAnalytics: enabled,
			trackingId: settings.trackingId ?? trackingId,
		}));
	}

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities> {
		const terminal = this.settings.terminal;
		const images = terminal?.images;
		return {
			...(images === "kitty" || images === "iterm2" ? { images } : images === false ? { images: null } : {}),
			...(typeof terminal?.trueColor === "boolean" ? { trueColor: terminal.trueColor } : {}),
			...(typeof terminal?.hyperlinks === "boolean" ? { hyperlinks: terminal.hyperlinks } : {}),
		};
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		return typeof width === "number" && Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 60;
	}

	getTerminalResizeReflowMaxRows(): number | undefined {
		return this.settings.terminal?.resizeReflowMaxRows;
	}

	getClearOnShrink(): boolean {
		return this.settings.terminal?.clearOnShrink ?? process.env.NOTAGENT_LITE_CLEAR_ON_SHRINK === "1";
	}

	getTuiMode(): TuiMode {
		return this.settings.tuiMode ?? "regular";
	}

	getHistorySettings(): HistorySettings {
		return { persistence: "save-all", maxBytes: 1024 * 1024, ...this.settings.history };
	}

	setHistoryPersistence(persistence: HistorySettings["persistence"]): void {
		this.update("global", { history: { persistence } });
	}

	getNotificationSettings(): NotificationSettings {
		return { enabled: true, method: "auto", condition: "unfocused", ...this.settings.notifications };
	}

	setNotificationsEnabled(enabled: boolean): void {
		this.update("global", { notifications: { enabled } });
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint" ? "resume-hint" : "transcript";
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : "auto";
	}

	getFullscreenWheelScrollLines(): WheelScrollLines {
		const lines = this.settings.fullscreenWheelScrollLines;
		return typeof lines === "number" && Number.isFinite(lines) ? Math.max(1, Math.min(100, Math.floor(lines))) : "auto";
	}

	getDefaultTools(defaults: readonly string[] = DEFAULT_TOOL_NAMES): string[] | undefined {
		const tools = this.settings.defaultTools;
		if (tools === undefined) return undefined;
		return resolveTools(Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : [], defaults);
	}

	getTreeFilterMode(): NonNullable<Settings["treeFilterMode"]> {
		const mode = this.settings.treeFilterMode;
		return mode && ["no-tools", "user-only", "labeled-only", "all"].includes(mode) ? mode : "default";
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.NOTAGENT_LITE_HARDWARE_CURSOR === "1";
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : 1;
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : "streaming";
	}

	getWarnings(): WarningSettings {
		return { ...this.settings.warnings };
	}

	setWarnings(warnings: WarningSettings): void {
		const replacement = { ...warnings };
		this.change("global", (settings) => ({ ...settings, warnings: replacement }));
	}

	getAnthropicExtraUsageWarning(): boolean {
		return this.settings.warnings?.anthropicExtraUsage ?? true;
	}

	setAnthropicExtraUsageWarning(enabled: boolean): void {
		this.update("global", { warnings: { anthropicExtraUsage: enabled } });
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	setDefaultProvider(provider: string): void {
		this.update("global", { defaultProvider: provider });
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultModel(modelId: string): void {
		this.update("global", { defaultModel: modelId });
	}

	getSteeringMode(): NonNullable<Settings["steeringMode"]> {
		return this.settings.steeringMode || "one-at-a-time";
	}

	setSteeringMode(mode: NonNullable<Settings["steeringMode"]>): void {
		this.update("global", { steeringMode: mode });
	}

	getFollowUpMode(): NonNullable<Settings["followUpMode"]> {
		return this.settings.followUpMode || "one-at-a-time";
	}

	setFollowUpMode(mode: NonNullable<Settings["followUpMode"]>): void {
		this.update("global", { followUpMode: mode });
	}

	setTheme(theme: string): void {
		this.update("global", { theme: theme });
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.update("global", { defaultThinkingLevel: level });
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? "auto";
	}

	setTransport(transport: TransportSetting): void {
		this.update("global", { transport: transport });
	}

	setSessionShareDestination(destination: SessionShareDestination): void {
		this.update("global", { sessionShareDestination: destination });
	}

	getAutoSessionName(): boolean {
		return this.settings.autoSessionName ?? true;
	}

	setAutoSessionName(enabled: boolean): void {
		this.update("global", { autoSessionName: enabled });
	}

	getShellFileChanges(): boolean {
		return this.settings.shellFileChanges ?? true;
	}

	setShellFileChanges(enabled: boolean): void {
		this.update("global", { shellFileChanges: enabled });
	}

	getClaudeHooks(): ClaudeHookSettings {
		return this.settings.claudeHooks ?? {};
	}

	setClaudeHooks(enabled: boolean): void {
		this.update("global", { claudeHooks: { user: enabled, project: enabled } });
	}

	getShellEdits(): boolean {
		return this.settings.shellEdits ?? false;
	}

	setShellEdits(enabled: boolean): void {
		this.update("global", { shellEdits: enabled });
	}

	getContextFolding(): boolean {
		return this.settings.contextFolding ?? true;
	}

	setContextFolding(enabled: boolean): void {
		this.update("global", { contextFolding: enabled });
	}

	getAutomaticFolding(): boolean {
		return this.settings.automaticFolding ?? true;
	}

	setAutomaticFolding(enabled: boolean): void {
		this.update("global", { automaticFolding: enabled });
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? true;
	}

	setCompactionEnabled(enabled: boolean): void {
		this.update("global", { compaction: { enabled: enabled } });
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? false;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? true;
	}

	setRetryEnabled(enabled: boolean): void {
		this.update("global", { retry: { enabled: enabled } });
	}

	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.update("global", { cacheWarming: mode });
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? false;
	}

	setHideThinkingBlock(hide: boolean): void {
		this.update("global", { hideThinkingBlock: hide });
	}

	getShowCacheMissNotices(): boolean {
		return this.settings.showCacheMissNotices ?? false;
	}

	setShowCacheMissNotices(show: boolean): void {
		this.update("global", { showCacheMissNotices: show });
	}

	setShellPath(path: string | undefined): void {
		this.update("global", { shellPath: path });
	}

	setQuietStartup(quiet: QuietStartup): void {
		this.update("global", { quietStartup: quiet });
	}

	setDefaultProjectTrust(trust: DefaultProjectTrust): void {
		this.update("global", { defaultProjectTrust: trust });
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.update("global", { shellCommandPrefix: prefix });
	}

	getNpmCommand(): string[] | undefined {
		return structuredClone(this.settings.npmCommand);
	}

	setNpmCommand(command: string[] | undefined): void {
		this.update("global", { npmCommand: command });
	}

	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? false;
	}

	setCollapseChangelog(collapse: boolean): void {
		this.update("global", { collapseChangelog: collapse });
	}

	getEnableInstallTelemetry(): boolean {
		return this.settings.enableInstallTelemetry ?? true;
	}

	setEnableInstallTelemetry(enabled: boolean): void {
		this.update("global", { enableInstallTelemetry: enabled });
	}

	getEnableAnalytics(): boolean {
		return this.settings.enableAnalytics ?? false;
	}

	getPackages(): PackageSource[] {
		return structuredClone(this.settings.packages ?? []);
	}

	setPackages(packages: PackageSource[]): void {
		this.update("global", { packages: packages });
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.update("project", { packages: packages });
	}

	getExtensionPaths(): string[] {
		return structuredClone(this.settings.extensions ?? []);
	}

	setExtensionPaths(paths: string[]): void {
		this.update("global", { extensions: paths });
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.update("project", { extensions: paths });
	}

	getSkillPaths(): string[] {
		return structuredClone(this.settings.skills ?? []);
	}

	setSkillPaths(paths: string[]): void {
		this.update("global", { skills: paths });
	}

	setProjectSkillPaths(paths: string[]): void {
		this.update("project", { skills: paths });
	}

	getPromptTemplatePaths(): string[] {
		return structuredClone(this.settings.prompts ?? []);
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.update("global", { prompts: paths });
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.update("project", { prompts: paths });
	}

	getThemePaths(): string[] {
		return structuredClone(this.settings.themes ?? []);
	}

	setThemePaths(paths: string[]): void {
		this.update("global", { themes: paths });
	}

	setProjectThemePaths(paths: string[]): void {
		this.update("project", { themes: paths });
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? true;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.update("global", { enableSkillCommands: enabled });
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return structuredClone(this.settings.thinkingBudgets);
	}

	getShowLinkUrls(): boolean {
		return this.settings.markdown?.showLinkUrls ?? false;
	}
	setShowLinkUrls(show: boolean): void {
		this.update("global", { markdown: { showLinkUrls: show } });
	}
	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? true;
	}

	setShowImages(show: boolean): void {
		this.update("global", { terminal: { showImages: show } });
	}

	setImageWidthCells(width: number): void {
		this.update("global", { terminal: { imageWidthCells: Math.max(1, Math.floor(width)) } });
	}

	setClearOnShrink(enabled: boolean): void {
		this.update("global", { terminal: { clearOnShrink: enabled } });
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? false;
	}

	setShowTerminalProgress(enabled: boolean): void {
		this.update("global", { terminal: { showTerminalProgress: enabled } });
	}

	setTuiMode(mode: TuiMode): void {
		this.update("global", { tuiMode: mode });
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.update("global", { fullscreenExitOutput: output });
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.update("global", { fullscreenScrollbar: mode });
	}

	getFullscreenCopyOnSelect(): boolean {
		return this.settings.fullscreenCopyOnSelect ?? true;
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		this.update("global", { fullscreenCopyOnSelect: enabled });
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		this.update("global", {
			fullscreenWheelScrollLines: lines === "auto" ? lines : Math.max(1, Math.min(100, Math.floor(lines))),
		});
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? true;
	}

	setImageAutoResize(enabled: boolean): void {
		this.update("global", { images: { autoResize: enabled } });
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? false;
	}

	setBlockImages(blocked: boolean): void {
		this.update("global", { images: { blockImages: blocked } });
	}

	getEnabledModels(): string[] | undefined {
		return structuredClone(this.settings.enabledModels);
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.update("global", { enabledModels: patterns });
	}

	getDoubleEscapeAction(): NonNullable<Settings["doubleEscapeAction"]> {
		return this.settings.doubleEscapeAction ?? "tree";
	}

	setDoubleEscapeAction(action: NonNullable<Settings["doubleEscapeAction"]>): void {
		this.update("global", { doubleEscapeAction: action });
	}

	setTreeFilterMode(mode: NonNullable<Settings["treeFilterMode"]>): void {
		this.update("global", { treeFilterMode: mode });
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.update("global", { showHardwareCursor: enabled });
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? 0;
	}

	setEditorPaddingX(padding: number): void {
		this.update("global", { editorPaddingX: Math.max(0, Math.min(3, Math.floor(padding))) });
	}

	setOutputPad(padding: 0 | 1): void {
		this.update("global", { outputPad: padding });
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? 5;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.update("global", { autocompleteMaxVisible: Math.max(3, Math.min(20, Math.floor(maxVisible))) });
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? "  ";
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.update("global", { markdown: { mermaid: mode } });
	}
}
