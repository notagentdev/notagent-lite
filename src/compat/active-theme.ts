import { createBuiltinTheme, type Theme } from "../ui/index.ts";

const darkTheme = createBuiltinTheme("dark", "truecolor");

/** The one module-level state holder added for pi compatibility. The interactive host publishes its theme here. */
let activeTheme: Theme = darkTheme;

export function setActiveTheme(theme: Theme): void {
	activeTheme = theme;
}

export function getActiveTheme(): Theme {
	return activeTheme;
}

/** Components may keep the same theme callbacks across theme changes. Bind methods to the current instance. */
export const liveTheme = new Proxy(darkTheme, {
	get(target, key) {
		const value: unknown = Reflect.get(activeTheme, key);
		return typeof value === "function" ? value.bind(activeTheme) : value;
	},
});
