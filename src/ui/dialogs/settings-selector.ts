import { type Component, type SettingItem, SettingsList } from "@notagent-lite/tui";
import { blankRow, textRows } from "../text/layout.ts";
import { getSettingsListTheme } from "../theme/component-themes.ts";
import { type DialogContext, framedRows, titleRows } from "./dialog-kit.ts";

/** One entry of the settings selector. */
export type SettingDefinition =
	| {
			readonly kind: "boolean";
			readonly id: string;
			readonly label: string;
			readonly description?: string;
			readonly value: boolean;
	  }
	| {
			readonly kind: "enum";
			readonly id: string;
			readonly label: string;
			readonly description?: string;
			readonly value: string;
			readonly values: readonly string[];
	  }
	| {
			readonly kind: "submenu";
			readonly id: string;
			readonly label: string;
			readonly description?: string;
			readonly value: string;
			/** Builds the submenu (for example the theme selector); `done` closes it, with the chosen value if any. */
			readonly open: (current: string, done: (value?: string) => void) => Component;
	  };

export interface SettingsSelectorOptions {
	readonly title?: string;
	readonly settings: readonly SettingDefinition[];
	readonly maxVisible?: number;
	readonly changeNotice?: string;
	/** A setting changed: booleans as booleans, enum and submenu values as strings. */
	readonly onChange: (id: string, value: boolean | string) => void;
	readonly onClose: () => void;
}

const DEFAULT_MAX_VISIBLE = 10;

/**
 * The settings selector on the renderer's `SettingsList`: booleans and enums cycle with the confirm key, submenus
 * open in place, typing searches. The list reads its keys from the renderer's global key bindings, which the host
 * sets to the application's manager.
 */
export class SettingsSelector implements Component {
	private readonly ctx: DialogContext;
	private readonly title: string;
	private readonly list: SettingsList;
	private notice?: string;

	constructor(ctx: DialogContext, options: SettingsSelectorOptions) {
		this.ctx = ctx;
		this.title = options.title ?? "Settings";
		const kinds = new Map(options.settings.map((setting) => [setting.id, setting.kind]));
		this.list = new SettingsList(
			options.settings.map(toSettingItem),
			options.maxVisible ?? DEFAULT_MAX_VISIBLE,
			getSettingsListTheme(ctx.theme),
			(id, value) => {
				options.onChange(id, kinds.get(id) === "boolean" ? value === "true" : value);
				this.notice = options.changeNotice;
			},
			options.onClose,
			{ enableSearch: true },
		);
	}

	/** Shows a value the host changed by other means. */
	updateValue(id: string, value: boolean | string): void {
		this.list.updateValue(id, String(value));
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}

	render(width: number): string[] {
		return framedRows(this.ctx, width, [
			...titleRows(this.ctx, this.title, width),
			blankRow(width),
			...this.list.render(width),
			...(this.notice ? textRows(this.ctx.theme.fg("muted", this.notice), 1, width) : []),
		]);
	}

	invalidate(): void {
		this.list.invalidate();
	}
}

function toSettingItem(setting: SettingDefinition): SettingItem {
	switch (setting.kind) {
		case "boolean":
			return { ...base(setting), currentValue: String(setting.value), values: ["true", "false"] };
		case "enum":
			return { ...base(setting), currentValue: setting.value, values: [...setting.values] };
		case "submenu":
			return { ...base(setting), currentValue: setting.value, submenu: setting.open };
	}
}

function base(setting: SettingDefinition): Pick<SettingItem, "id" | "label" | "description"> {
	return { id: setting.id, label: setting.label, description: setting.description };
}
