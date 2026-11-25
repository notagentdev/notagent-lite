/** Keep only the smallest items when sorting an entire directory would be disproportionate. */
export function sortedPrefix<T>(limit: number, compare: (a: T, b: T) => number) {
	const heap: T[] = [];

	function add(value: T) {
		const largest = heap[0];
		if (heap.length < limit) {
			let index = heap.length;
			heap.push(value);
			while (index > 0) {
				const parent = Math.floor((index - 1) / 2);
				const item = heap[parent];
				if (item === undefined || compare(item, value) >= 0) break;
				heap[index] = item;
				index = parent;
			}
			heap[index] = value;
		} else if (largest !== undefined && compare(value, largest) < 0) {
			let index = 0;
			while (true) {
				let child = index * 2 + 1;
				let item = heap[child];
				const right = heap[child + 1];
				if (item !== undefined && right !== undefined && compare(right, item) > 0) {
					child++;
					item = right;
				}
				if (item === undefined || compare(item, value) <= 0) break;
				heap[index] = item;
				index = child;
			}
			heap[index] = value;
		}
	}

	return { add, entries: () => heap.sort(compare) };
}
