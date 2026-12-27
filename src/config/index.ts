export { type AtomicWriteOptions, writeFileAtomic } from "../fs/index.ts";
export { FileCredentialStore, readPrivateFile } from "./credentials.ts";
export {
	type ExperimentalFeature,
	type ExperimentalSettings,
	experimentalFeatures,
	experimentalNames,
	isExperimentalFeature,
	isOnByDefault,
	onlyExperiments,
	resolveExperimental,
} from "./experimental.ts";
export {
	acquireLock,
	formatJson,
	isRecord,
	linkedFile,
	parseJsonObject,
	readOptionalFile,
	withFileLock,
} from "./files.ts";
export { blankComments } from "./json-text.ts";
export {
	APP_NAME,
	CONFIG_DIR_NAME,
	type ConfigPathOptions,
	expandHome,
	getAgentDir,
	getAgentPaths,
	getPiAgentDir,
	getPiCompatibilityPaths,
	getProjectPaths,
	VERSION,
} from "./paths.ts";
export { type ConfigValueOptions, ConfigValueResolver } from "./resolve-value.ts";
export { SettingsManager } from "./settings.ts";
export { DARK_THEME, LIGHT_THEME } from "./theme/builtin.ts";
export {
	adaptTheme,
	type BuiltinThemeName,
	createBuiltinTheme,
	createTheme,
	loadThemeFile,
	parseThemeJson,
	validateThemeJson,
} from "./theme/load.ts";
export { bold, inverse, italic, strikethrough, underline } from "./theme/sgr.ts";
export { type ResolvedColorValue, Theme, type ThemeOptions, type UiThemeStyle } from "./theme/theme.ts";
export { THEME_TOKENS, type UiBg, type UiColor, type UiThemeJson, type UiToken } from "./theme/tokens.ts";
export { type TrustOptions, TrustStore } from "./trust.ts";
export type * from "./types.ts";
export type { SettingsManager as SettingsManagerContract } from "./types.ts";
