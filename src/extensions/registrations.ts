import type { KeyId } from "@notagent-lite/tui";
import type { ResourceDiagnostic } from "../resources/index.ts";
import type { KeybindingsConfig } from "../ui/index.ts";
import type { Extension, ExtensionShortcut, RegisteredCommand, ResolvedCommand } from "./types.ts";

const protectedBindings = new Set([
	"app.interrupt",
	"app.clear",
	"app.exit",
	"app.suspend",
	"app.thinking.cycle",
	"app.model.cycleForward",
	"app.model.cycleBackward",
	"app.model.select",
	"app.tools.expand",
	"app.thinking.toggle",
	"app.editor.external",
	"app.message.copy",
	"app.message.followUp",
	"tui.input.submit",
	"tui.select.confirm",
	"tui.select.cancel",
	"tui.input.copy",
	"tui.editor.deleteToLineEnd",
]);

const KEY_ALIASES: Readonly<Record<string, string>> = { esc: "escape", return: "enter" };

/** One spelling for every key id that names the same key: `shift+ctrl+p` and `ctrl+shift+p`, `esc` and `escape`. */
function canonicalKey(id: string): string {
	const [, modifiers = "", key = ""] = /^((?:(?:ctrl|shift|alt|super)\+)*)(.*)$/.exec(id.toLowerCase()) ?? [];
	return [...modifiers.split("+").filter(Boolean).sort(), KEY_ALIASES[key] ?? key].join("+");
}

export function resolveShortcuts(extensions: readonly Extension[], keybindings: KeybindingsConfig) {
	const blocked = new Map<string, string>();
	const builtIn = new Map<string, string>();
	for (const [action, bindings] of Object.entries(keybindings)) {
		if (bindings === undefined) continue;
		const target = protectedBindings.has(action) ? blocked : builtIn;
		for (const key of Array.isArray(bindings) ? bindings : [bindings]) target.set(canonicalKey(key), action);
	}
	const shortcuts = new Map<KeyId, ExtensionShortcut>();
	const owners = new Map<string, string>();
	const diagnostics: ResourceDiagnostic[] = [];
	for (const extension of extensions) {
		for (const [key, shortcut] of extension.shortcuts) {
			const canonical = canonicalKey(key);
			const winner = blocked.get(canonical) ?? owners.get(canonical);
			if (winner) {
				diagnostics.push({
					type: "warning",
					path: extension.path,
					message: `Extension shortcut "${key}" from ${extension.path} conflicts with ${winner}. Skipping.`,
				});
				continue;
			}
			const action = builtIn.get(canonical);
			if (action)
				diagnostics.push({
					type: "warning",
					path: extension.path,
					message: `Extension shortcut "${key}" from ${extension.path} overrides ${action}.`,
				});
			owners.set(canonical, shortcut.extensionPath);
			shortcuts.set(key, shortcut);
		}
	}
	return { shortcuts, diagnostics };
}

export function resolveCommands(extensions: readonly Extension[]) {
	const commands: RegisteredCommand[] = extensions.flatMap((extension) => [...extension.commands.values()]);
	const counts = new Map<string, number>();
	for (const { name } of commands) counts.set(name, (counts.get(name) ?? 0) + 1);
	const seen = new Map<string, number>();
	const resolved = new Map<string, ResolvedCommand>();
	for (const command of commands) {
		const { name } = command;
		let occurrence = (seen.get(name) ?? 0) + 1;
		seen.set(name, occurrence);
		let invocationName = (counts.get(name) ?? 0) > 1 ? `${name}:${occurrence}` : name;
		while (resolved.has(invocationName)) invocationName = `${name}:${++occurrence}`;
		resolved.set(invocationName, { ...command, invocationName });
	}
	return resolved;
}

export function collectFirst<T>(
	extensions: readonly Extension[],
	get: (extension: Extension) => Map<string, T> | undefined,
) {
	const result = new Map<string, T>();
	for (const extension of extensions) {
		for (const [name, value] of get(extension) ?? []) {
			if (!result.has(name)) result.set(name, value);
		}
	}
	return result;
}
