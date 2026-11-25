import { getAgentDir } from "../config/index.ts";
import { loadHooks } from "../hooks/index.ts";
import {
	createMutationCoordinator,
	resolveSearchBackend,
	resolveShellBackend,
	type ToolsOptions,
} from "../tools/index.ts";
import type { SessionDependencies } from "./create.ts";
import type { SessionEvents } from "./events.ts";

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
	const hookConfig = !dependencies.hooks && agentDir ? await loadHooks({ agentDir, cwd, projectTrusted }) : undefined;
	for (const diagnostic of hookConfig?.diagnostics ?? []) report({ type: "hook_load_diagnostic", diagnostic });
	const hooks = dependencies.hooks ?? hookConfig?.hooks;
	const hookShell =
		dependencies.hookShell ??
		(hooks?.length && settings.getShellCommandPrefix() && shell.executable
			? await resolveShellBackend({ shell: shell.dialect, shellPath: shell.executable })
			: shell);
	const searchBackend = toolOptions?.searchBackend ?? (await resolveSearchBackend({ cwd, signal }));
	signal?.throwIfAborted();
	return {
		...dependencies,
		projectTrusted,
		hookShell,
		hooks,
		toolOptions: {
			...toolOptions,
			agentDir: toolAgentDir,
			searchBackend,
			mutations: toolOptions?.mutations ?? createMutationCoordinator(),
		},
	};
}
