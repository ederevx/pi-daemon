/** pi-daemon — the agent-comms CLI's exit vocabulary. */

/** The CLI's exit codes; they are the failure vocabulary of the profile. */
export class CommsExit {
	static readonly OK = 0;
	static readonly USAGE = 1;
	static readonly DECLINED = 2;
	static readonly TIMED_OUT = 3;
	static readonly NO_SERVICE = 4;
	static readonly RPC_ERROR = 5;
	static readonly UNAUTHORIZED = 6;
	static readonly AMBIGUOUS = 7;

	/** A human label for one exit code. */
	static label(code: number | null): string {
		switch (code) {
			case CommsExit.OK: return "ok";
			case CommsExit.USAGE: return "usage";
			case CommsExit.DECLINED: return "declined";
			case CommsExit.TIMED_OUT: return "empty wait";
			case CommsExit.NO_SERVICE: return "no service";
			case CommsExit.RPC_ERROR: return "remote error";
			case CommsExit.UNAUTHORIZED: return "unauthorized";
			case CommsExit.AMBIGUOUS: return "ambiguous";
			default: return "unknown";
		}
	}
}
