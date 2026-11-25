/** `1h 5m`, `1m 35s` or `59s`, rounded down. */
export function formatDuration(ms: number): string {
	const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

/** A running time: nothing below one second, then {@link formatDuration}. */
export function formatLiveDuration(ms: number): string | undefined {
	return ms < 1000 ? undefined : formatDuration(ms);
}

/** A final time: `523ms` below one second, then {@link formatDuration}. */
export function formatPreciseDuration(ms: number): string {
	return ms < 1000 ? `${Math.max(0, Math.floor(ms))}ms` : formatDuration(ms);
}

/** Footer token counts: `999`, `1.2k`, `12k` (whole thousands rounded half up), `1.2M`, `12M`. */
export function formatTokenCount(count: number): string {
	if (count < 1000) return `${Math.round(count)}`;
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

/** An integer with thousands separators: `12,345`. */
export function formatThousands(count: number): string {
	return Math.round(count)
		.toString()
		.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** A byte size: `512B`, `50.0KB`, `1.2MB`. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** `N word` or `N words`. */
export function pluralize(count: number, singular: string, plural: string): string {
	return `${count} ${count === 1 ? singular : plural}`;
}
