/** Serializes read/validate/append operations over the active journal. */
export class SessionWrites {
	private tail = Promise.resolve();

	run<T>(operation: () => Promise<T> | T): Promise<T> {
		const result = this.tail.then(operation);
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	flush(): Promise<void> {
		return this.tail;
	}
}
