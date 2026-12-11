/**
 * pi-daemon — the tool-completion method dispatcher.
 *
 * One responsibility: decide what one valid RPC method returns: the
 * advertisement, the binding description, or the JSON-RPC unknown-method
 * error. It does not touch the bus.
 */

import {
	COMPLETION_DESCRIBE,
	COMPLETION_HELLO,
	COMPLETION_METHODS,
	COMPLETION_SERVICE,
	COMPLETION_VERSION,
	type CompletionBinding,
	type CompletionReply,
} from "./protocol.ts";

export class CompletionDispatcher {
	constructor(private readonly bindings: readonly CompletionBinding[]) {}

	/** Resolve one method name to its reply payload. */
	dispatch(method: string): CompletionReply {
		if (method === COMPLETION_HELLO) {
			return {
				result: {
					service: COMPLETION_SERVICE,
					version: COMPLETION_VERSION,
					methods: [...COMPLETION_METHODS],
					topics: [],
				},
			};
		}
		if (method === COMPLETION_DESCRIBE) {
			return { result: { bindings: this.bindings } };
		}
		return { error: { code: -32601, message: "method not found" } };
	}
}
