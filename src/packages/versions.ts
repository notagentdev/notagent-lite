interface Version {
	raw: string;
	release: string[];
	prerelease?: string[];
}

const number = /^(?:0|[1-9]\d*)$/;
const identifier = /^[a-zA-Z\d-]+$/;

function parseVersion(value: unknown): Version {
	if (typeof value !== "string") throw new Error("Expected an npm version");
	const match = /^(\d+\.\d+\.\d+)(?:-([a-zA-Z\d.-]+))?(?:\+([a-zA-Z\d.-]+))?$/.exec(value);
	const release = match?.[1]?.split(".");
	const prerelease = match?.[2]?.split(".");
	const build = match?.[3]?.split(".");
	if (
		!release?.every((part) => number.test(part)) ||
		prerelease?.some((part) => !identifier.test(part) || (/^\d+$/.test(part) && !number.test(part))) ||
		build?.some((part) => !identifier.test(part))
	) {
		throw new Error(`Invalid version returned by npm: ${JSON.stringify(value)}`);
	}
	return { raw: value, release, prerelease };
}

function compareParts(left: string[], right: string[]): number {
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		const a = left[index];
		const b = right[index];
		if (a === undefined || b === undefined || a === b) continue;
		const aNumber = number.test(a);
		const bNumber = number.test(b);
		if (aNumber !== bNumber) return aNumber ? -1 : 1;
		if (aNumber && a.length !== b.length) return a.length - b.length;
		return a < b ? -1 : 1;
	}
	return left.length - right.length;
}

function compareVersions(left: Version, right: Version): number {
	const release = compareParts(left.release, right.release);
	if (release !== 0) return release;
	if (!left.prerelease) return right.prerelease ? 1 : 0;
	return right.prerelease ? compareParts(left.prerelease, right.prerelease) : -1;
}

export function newestVersion(value: unknown): string {
	const versions: unknown[] = Array.isArray(value) ? value : [value];
	let newest: Version | undefined;
	for (const raw of versions) {
		const candidate = parseVersion(raw);
		if (!newest || compareVersions(candidate, newest) > 0) newest = candidate;
	}
	if (!newest) throw new Error("npm returned no matching versions");
	return newest.raw;
}
