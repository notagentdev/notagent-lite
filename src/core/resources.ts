import { dirname, isAbsolute, resolve } from "node:path";
import type { ResourceExtensionPaths } from "../resources/index.ts";
import type { Generation } from "./generation.ts";
import { awaitPolicy } from "./policy.ts";

type ExtensionPath = { path: string; extensionPath: string };

export async function discoverResources(
	generation: Generation,
	reason: "startup" | "reload",
	signal: AbortSignal,
): Promise<ResourceExtensionPaths> {
	if (!generation.extensions.hasHandlers("resources_discover")) return {};
	const paths = await awaitPolicy(() => generation.extensions.emitResourcesDiscover(generation.cwd, reason), signal);
	const owned = ({ path, extensionPath }: ExtensionPath) => {
		const baseDir = isAbsolute(extensionPath) ? dirname(extensionPath) : generation.cwd;
		return {
			path: resolve(baseDir, path),
			metadata: {
				source: extensionPath,
				baseDir,
				scope: "temporary" as const,
				origin: "top-level" as const,
			},
		};
	};
	const skillPaths = paths.skillPaths.map(owned);
	const promptPaths = paths.promptPaths.map(owned);
	const themePaths = paths.themePaths.map(owned);
	if (skillPaths.length || promptPaths.length) {
		await generation.resources.extendResources({ skillPaths, promptPaths });
		generation.rebuildSystem();
	}
	if (themePaths.length) await generation.dependencies.applyThemePaths?.(themePaths);
	return { skillPaths, promptPaths, themePaths };
}
