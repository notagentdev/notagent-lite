import { AsyncLocalStorage } from "node:async_hooks";

/** Propagate the extension path into asynchronous work started by its callbacks, including detached timers. */
export const extensionSource = new AsyncLocalStorage<string>();
