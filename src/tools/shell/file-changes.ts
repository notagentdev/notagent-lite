/** One file that differs between the snapshots before and after a shell command. */
export interface FileChange {
	/** Absolute path. */
	path: string;
	status: "created" | "deleted" | "modified";
	/** Changed line counts; absent for a binary file. */
	added?: number;
	removed?: number;
	/** Display diff in the edit tool's format; absent when it is binary, too large or not taken. */
	diff?: string;
}

/**
 * The files of a Git repository that changed while a shell command ran. For display only: a change that another
 * process made at the same time is listed too, and ignored files are not.
 */
export interface FileChanges {
	files: FileChange[];
	/** Changed files beyond the listed ones. */
	moreFiles?: number;
	/** The command has a git step that can move the working tree, so the changes may not be edits. */
	gitStep?: true;
	/** Another shell command ran in the repository at the same time. */
	shared?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isCount(value: unknown): boolean {
	return value === undefined || typeof value === "number";
}

function isFileChange(value: unknown): value is FileChange {
	return (
		isRecord(value) &&
		typeof value.path === "string" &&
		(value.status === "created" || value.status === "deleted" || value.status === "modified") &&
		isCount(value.added) &&
		isCount(value.removed) &&
		(value.diff === undefined || typeof value.diff === "string")
	);
}

function isFileChanges(value: unknown): value is FileChanges {
	return isRecord(value) && Array.isArray(value.files) && value.files.every(isFileChange) && isCount(value.moreFiles);
}

/** The file changes in a shell result's details, which reach the views and codemode untyped. */
export function fileChangesOf(details: unknown): FileChanges | undefined {
	return isRecord(details) && isFileChanges(details.fileChanges) ? details.fileChanges : undefined;
}
