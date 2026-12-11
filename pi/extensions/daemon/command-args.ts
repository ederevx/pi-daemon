/** A command handler's arguments, whichever shape pi hands over. */
export function commandArgs(args: unknown): string {
	if (Array.isArray(args)) return args.map((part) => String(part)).join(" ");
	return String(args ?? "").trim();
}
