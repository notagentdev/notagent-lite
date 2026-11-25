import type { EventBus, EventBusController } from "./types.ts";

export type EventBusErrorHandler = (channel: string, error: unknown) => void;

export function createEventBus(
	reportError: EventBusErrorHandler = (channel, error) => {
		console.error(`Extension event bus listener for "${channel}" failed`, error);
	},
): EventBusController {
	const channels = new Map<string, Set<(data: unknown) => void>>();
	const report = (channel: string, error: unknown) => {
		try {
			reportError(channel, error);
		} catch (failure) {
			console.error(`Could not report extension event bus error on "${channel}"`, failure);
		}
	};
	return {
		emit(channel, data) {
			for (const listener of [...(channels.get(channel) ?? [])]) {
				try {
					Promise.resolve(listener(data)).catch((error) => report(channel, error));
				} catch (error) {
					report(channel, error);
				}
			}
		},
		on(channel, listener) {
			const listeners = channels.get(channel) ?? new Set();
			const subscription = (data: unknown) => listener(data);
			listeners.add(subscription);
			channels.set(channel, listeners);
			return () => {
				listeners.delete(subscription);
				if (listeners.size === 0 && channels.get(channel) === listeners) channels.delete(channel);
			};
		},
		clear() {
			channels.clear();
		},
	};
}

export function subscribeOwned(
	bus: EventBus,
	channel: string,
	handler: (data: unknown) => void,
	reportError: EventBusErrorHandler,
): () => void {
	return bus.on(channel, (data) => {
		try {
			Promise.resolve(handler(data)).catch((error) => reportError(channel, error));
		} catch (error) {
			reportError(channel, error);
		}
	});
}
