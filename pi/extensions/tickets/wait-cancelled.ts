/** pi-daemon — the wait ended before a request could complete: the
 *  bound, an abort, or a queued message cancelled it. Not a daemon
 *  failure. */

export class WaitCancelled extends Error {
	constructor() {
		super("the wait ended before the daemon replied");
	}
}
