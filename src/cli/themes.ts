import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { getCapabilities, getTerminalColorMode } from "@notagent-lite/tui";
import type { SettingsManagerContract } from "../config/index.ts";
import { loadThemeFile, type Theme } from "../ui/index.ts";

export async function loadExplicitThemes(
	paths: readonly string[],
	settings: SettingsManagerContract,
	signal: AbortSignal,
	report: (message: string) => void,
): Promise<Theme[]> {
	const colorMode = getTerminalColorMode({ ...getCapabilities(), ...settings.getTerminalCapabilityOverrides() });
	const themes: Theme[] = [];
	for (const path of paths) {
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
					themes.push(await loadThemeFile(file, colorMode));
				} catch (error) {
					report(error instanceof Error ? error.message : String(error));
				}
			}
		} catch (error) {
			signal.throwIfAborted();
			report(error instanceof Error ? error.message : String(error));
		}
	}
	return themes;
}
