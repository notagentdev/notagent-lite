export function shellLiteral(value: string, platform = process.platform): string {
	return platform === "win32" ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
}
