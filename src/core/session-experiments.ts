import {
	type ExperimentalSettings,
	experimentalNames,
	isExperimentalFeature,
	isRecord,
	resolveExperimental,
	type SettingsManagerContract,
} from "../config/index.ts";
import type { SessionManager } from "../session/index.ts";

const entryType = "notagent-lite:experimental";

/** Saved choices belong to a session. An older journal with no record uses the all-off defaults. */
export async function sessionExperiments(
	session: SessionManager,
	settings: SettingsManagerContract,
	resume: boolean,
	override?: Readonly<ExperimentalSettings>,
) {
	const sessionId = session.getSessionId();
	if (resume) {
		if (override) return override;
		const features = resolveExperimental();
		for (const entry of session.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== entryType) continue;
			const data = entry.data;
			if (!isRecord(data) || data.sessionId !== sessionId || !Array.isArray(data.enabled)) continue;
			for (const name of data.enabled) {
				if (typeof name === "string" && isExperimentalFeature(name)) features[name] = true;
			}
			break;
		}
		return features;
	}
	const features = override ?? settings.getExperimentalSettings();
	const enabled = experimentalNames.filter((name) => features[name]);
	if (enabled.length) await session.appendCustomEntry(entryType, { sessionId, enabled });
	return features;
}
