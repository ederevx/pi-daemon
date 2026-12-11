/**
 * pi-daemon — the delegation gate entry.
 *
 * The thin entry: one policy, one ledger, one sizer and one contract,
 * composed into the assessment tool, the gate that reads its receipts, and
 * the reuse gate that refuses a launch an existing session already serves.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { DelegationCloseNotice } from "./delegation/close-notice.ts";
import { DelegationContract } from "./delegation/contract.ts";
import { DelegationGate } from "./delegation/gate.ts";
import { DelegationLedger } from "./delegation/ledger.ts";
import { ReuseGate } from "./delegation/reuse-gate.ts";
import { TaskSizer } from "./delegation/task-size.ts";
import { PreDelegationTool } from "./delegation/tool.ts";
import { DelegationPolicy } from "./settings/delegation-policy.ts";

export default function (pi: ExtensionAPI) {
	const policy = new DelegationPolicy();
	const ledger = new DelegationLedger();
	const sizer = new TaskSizer(policy);
	const contract = new DelegationContract();
	new PreDelegationTool(ledger, sizer, contract).register(pi);
	new DelegationGate(policy, ledger, sizer, contract).register(pi);
	new ReuseGate(policy, contract, ledger, sizer).register(pi);
	new DelegationCloseNotice(policy).register(pi);
}
