/** Error thrown when the daemon cannot be reached or misbehaves.
 *  ambiguous=true means the request may have been acted on already. */
export class DaemonUnavailable extends Error {
	constructor(
		message: string,
		public readonly ambiguous = false,
	) {
		super(message);
	}
}
