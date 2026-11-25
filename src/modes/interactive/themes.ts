import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getCapabilities, getTerminalColorMode, type TerminalColorMode } from "@notagent-lite/tui";
import { CONFIG_DIR_NAME, expandHome, type SettingsManagerContract } from "../../config/index.ts";
import {
	type BuiltinThemeName,
	createBuiltinTheme,
	detectColorFgBgTheme,
	loadThemeFile,
	resolveThemeSetting,
	type Theme,
} from "../../ui/index.ts";

export class Themes {
	private readonly builtins: readonly Theme[];
	private readonly colorMode: TerminalColorMode;
	private readonly provided?: () => readonly Theme[];
	private files: readonly Theme[] = [];
	private appearance = detectColorFgBgTheme(process.env.COLORFGBG) ?? "dark";

	constructor(settings: SettingsManagerContract, provided?: () => readonly Theme[]) {
		this.provided = provided;
		this.colorMode = getTerminalColorMode({ ...getCapabilities(), ...settings.getTerminalCapabilityOverrides() });
		this.builtins = [createBuiltinTheme("dark", this.colorMode), createBuiltinTheme("light", this.colorMode)];
	}

	clearFiles(): void {
		this.files = [];
	}

	list(): Theme[] {
		const themes = new Map<string, Theme>();
		for (const theme of [...this.builtins, ...this.files, ...(this.provided?.() ?? [])]) {
			if (theme.name) themes.set(theme.name, theme);
		}
		return [...themes.values()];
	}

	get(name: string): Theme | undefined {
		return this.list().find((theme) => theme.name === name);
	}

	setAppearance(appearance: BuiltinThemeName): void {
		this.appearance = appearance;
	}

	selected(settings: SettingsManagerContract): Theme | undefined {
		return this.get(resolveThemeSetting(settings.getThemeSetting(), this.appearance));
	}

	fallback(): Theme {
		return createBuiltinTheme(this.appearance, this.colorMode);
	}

	async load(
		settings: SettingsManagerContract,
		workspace: { cwd: string; agentDir: string; trusted: boolean },
		additional: readonly string[],
		signal: AbortSignal,
		report: (error: unknown) => void,
		current: () => boolean,
	): Promise<void> {
		if (this.provided) return;
		const { cwd, agentDir, trusted } = workspace;
		const projectDir = join(cwd, CONFIG_DIR_NAME);
		const paths = new Map<string, boolean>([
			[join(agentDir, "themes"), true],
			...configuredPaths(agentDir, settings.getGlobalSettings().themes),
			...(trusted
				? [
						[join(projectDir, "themes"), true] as const,
						...configuredPaths(projectDir, settings.getProjectSettings().themes),
					]
				: []),
			...configuredPaths(cwd, additional),
		]);
		const themes: Theme[] = [];
		for (const [path, optional] of paths) {
			signal.throwIfAborted();
			try {
				const files = (await stat(path)).isDirectory()
					? (await readdir(path))
							.filter((file) => file.endsWith(".json"))
							.sort()
							.map((file) => join(path, file))
					: [path];
				for (const file of files) {
					signal.throwIfAborted();
					try {
						themes.push(await loadThemeFile(file, this.colorMode));
					} catch (error) {
						report(error);
					}
				}
			} catch (error) {
				if (!(optional && error instanceof Error && "code" in error && error.code === "ENOENT")) report(error);
			}
		}
		signal.throwIfAborted();
		if (current()) this.files = themes;
	}
}

function configuredPaths(root: string, paths: readonly string[] = []): [string, boolean][] {
	return paths.map((path) => [resolve(root, expandHome(path)), false]);
}
