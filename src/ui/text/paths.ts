/** `~` for the home directory at the start of a path; either separator counts, so Windows paths work too. */
export function shortenHome(path: string, homeDir: string | undefined): string {
	const home = homeDir?.replace(/[\\/]+$/, "");
	if (!home || !path.startsWith(home)) return path;
	const rest = path.slice(home.length);
	return rest === "" || rest.startsWith("/") || rest.startsWith("\\") ? `~${rest}` : path;
}
