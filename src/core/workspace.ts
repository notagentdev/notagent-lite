import { blankComments, getAgentDir } from "../config/index.ts";
import { loadClaudeHooks, loadHooks } from "../hooks/index.ts";
import {
	createMutationCoordinator,
	resolveSearchBackend,
	resolveShellBackend,
	type ToolsOptions,
} from "../tools/index.ts";
import type { SessionDependencies } from "./create.ts";
import type { SessionEvents } from "./events.ts";

/** Loads the hooks in Claude Code format from the sources that the settings enable. */
export function loadConfiguredClaudeHooks({
	settings,
	...options
}: Pick<Parameters<typeof loadClaudeHooks>[0], "agentDir" | "cwd" | "projectTrusted" | "env"> &
	Pick<SessionDependencies, "settings">) {
	return loadClaudeHooks({ ...options, sources: settings.getClaudeHooks(), cleanSettings: blankComments });
}

export async function prepareWorkspace(
	dependencies: SessionDependencies,
	cwd: string,
	toolOptions: ToolsOptions | undefined,
	report: SessionEvents["emit"],
	signal?: AbortSignal,
	reloadResources = true,
): Promise<SessionDependencies & { toolOptions: ToolsOptions }> {
	const { settings, resources, shell } = dependencies;
	const projectTrusted = dependencies.projectTrusted ?? settings.isProjectTrusted();
	const agentDir = dependencies.agentDir ?? toolOptions?.agentDir;
	const toolAgentDir = agentDir ?? getAgentDir();
	if (projectTrusted !== settings.isProjectTrusted()) {
		settings.setProjectTrusted(projectTrusted);
		await settings.reload();
	}
	if (reloadResources) await resources.reload({ projectTrusted });
	const [hookConfig, claudeConfig] = await Promise.all([
		!dependencies.hooks && agentDir
			? loadHooks({ agentDir, cwd, projectTrusted, cleanSettings: blankComments })
			: undefined,
		!dependencies.claudeHooks && agentDir
			? loadConfiguredClaudeHooks({ agentDir, cwd, projectTrusted, settings })
			: undefined,
	]);
	for (const diagnostic of [...(hookConfig?.diagnostics ?? []), ...(claudeConfig?.diagnostics ?? [])])
		report({ type: "hook_load_diagnostic", diagnostic });
	const claudeHooks = dependencies.claudeHooks ?? claudeConfig?.config;
	const hooks = dependencies.hooks ?? hookConfig?.hooks;
	const hookShell =
		dependencies.hookShell ??
		((agentDir || hooks?.length || claudeHooks?.hooks.length) && settings.getShellCommandPrefix() && shell.executable
			? await resolveShellBackend({ shell: shell.dialect, shellPath: shell.executable })
			: shell);
	const searchBackend = toolOptions?.searchBackend ?? (await resolveSearchBackend({ cwd, signal }));
	signal?.throwIfAborted();
	return {
		...dependencies,
		projectTrusted,
		hookShell,
		hooks,
		claudeHooks,
		toolOptions: {
			...toolOptions,
			agentDir: toolAgentDir,
			searchBackend,
			mutations: toolOptions?.mutations ?? createMutationCoordinator(),
		},
	};
}
