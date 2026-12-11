/**
 * pi-daemon — the `tool-completion` capability provider (pi-rpc/1).
 *
 * A consumer that holds an acknowledgment needs one thing: which
 * registered tool resolves it. This service answers that question and
 * nothing else - it never retrieves output and never executes work, so a
 * resolver call still travels through pi's own tool validation, hooks, and
 * permission checks.
 *
 * The in-process profile of docs/pi-services.md applies: requests arrive
 * on `pi-rpc/<service>`, replies leave on `pi-rpc/<service>/reply`, and
 * `rpc.hello` is answered synchronously inside the handler so a consumer
 * that has no reply by the time `emit` returns knows no provider exists.
 */

import type { EventBus } from "@earendil-works/pi-coding-agent";

import { CompletionDispatcher } from "./dispatcher.ts";
import {
	COMPLETION_CHANNEL,
	COMPLETION_REPLY_CHANNEL,
	COMPLETION_RPC_VERSION,
	type CompletionBinding,
	type CompletionMessage,
} from "./protocol.ts";

export class ToolCompletionService {
	private readonly bus: EventBus;
	private readonly dispatcher: CompletionDispatcher;

	constructor(bus: EventBus, bindings: readonly CompletionBinding[]) {
		this.bus = bus;
		this.dispatcher = new CompletionDispatcher(bindings);
	}

	/** Publish the capability; returns the unsubscribe to call on shutdown. */
	start(): () => void {
		return this.bus.on(COMPLETION_CHANNEL, (data) => this.handle(data));
	}

	/** Answer one request. Every reply is produced before an `await`, which
	 *  is what lets a consumer treat a silent `emit` as "no provider". */
	private handle(data: unknown): void {
		const message = data as CompletionMessage | undefined;
		if (!message || message.jsonrpc !== COMPLETION_RPC_VERSION) return;
		if (typeof message.id !== "string") return;
		if (typeof message.method !== "string") return;
		this.bus.emit(COMPLETION_REPLY_CHANNEL, {
			jsonrpc: COMPLETION_RPC_VERSION,
			id: message.id,
			...this.dispatcher.dispatch(message.method),
		});
	}
}
