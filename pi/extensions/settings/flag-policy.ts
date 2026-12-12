/** pi-daemon — one boolean setting's environment and stored precedence. */

import { SettingCodec } from "./codec.ts";
import { SettingSource, type ResolvedSetting } from "./setting-source.ts";
import { SettingsStore } from "./store.ts";

/** Where one flag lives and what it defaults to. */
export interface FlagPolicySpec {
	env: string;
	section: string;
	key?: string;
	fallback: boolean;
}

export class FlagPolicy {
	constructor(
		private readonly store: Pick<SettingsStore, "section">,
		private readonly spec: FlagPolicySpec,
	) {}

	/** Resolve the flag; the stored decoder defaults to JSON booleans. */
	resolve(
		decodeStored: (raw: unknown) => boolean | null =
			FlagPolicy.storedBoolean,
		readStored: () => unknown =
			() => SettingsStore.lookup(this.store.section(), this.path()),
	): ResolvedSetting<boolean> {
		return SettingSource.resolve(
			this.spec.env,
			readStored,
			this.spec.fallback,
			(raw) => FlagPolicy.decodeEnv(raw),
			decodeStored,
		);
	}

	/** The off-word environment decoder: any non-empty value but `off`
	 *  enables the flag. */
	static decodeEnv(raw: string): boolean {
		return raw !== "off";
	}

	/** The effective on/off value. */
	enabled(): boolean {
		return this.resolve().value;
	}

	/** The dotted key inside the piDaemon section. */
	private path(): string {
		return `${this.spec.section}.${this.spec.key ?? "enabled"}`;
	}

	/** A stored flag uses the same accepted spellings as a submitted one,
	 *  so the dock and the runtime read one declaration alike. */
	private static storedBoolean(raw: unknown): boolean | null {
		return SettingCodec.flag(raw);
	}
}
