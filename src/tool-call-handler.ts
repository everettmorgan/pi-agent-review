import type {
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
} from '@earendil-works/pi-coding-agent';
import {configPath, loadConfigFromPath} from './config.ts';
import {isSafeLocalRead} from './policy/safe-read.ts';
import {checkSecretGate} from './policy/secret-gate.ts';
import {deriveSessionRule} from './policy/session-allowlist.ts';
import type {InputReviewDecision} from './review/decision.ts';
import {reviewToolCall} from './review/input-reviewer.ts';
import {formatCost} from './review/model-call.ts';
import type {InputVerdict, RuntimeState} from './runtime-state.ts';
import {promptUserEscalation} from './ui/escalation.ts';
import {recordReviewLog, updateStatusBar} from './ui/review-log.ts';

type Deps = {
	pi: ExtensionAPI;
	state: RuntimeState;
};

type BlockSpec = {
	toolName: string;
	verdict: Extract<InputVerdict, 'hard-deny' | 'deny' | 'user-deny' | 'failure'>;
	summary: string;
	rationale: string;
	reason: string;
	cost: number;
	saferAlternative?: string;
};

const noWorkaroundGuidance = 'Do not pursue the same action through workarounds or policy circumvention. Choose a materially safer alternative or stop.';

function formatDetail(label: string, toolName: string, rationale: string, cost: number, saferAlternative?: string): string {
	const lines = [`${label}: ${toolName}`, '', rationale];
	if (saferAlternative !== undefined) {
		lines.push('', `Alternative: ${saferAlternative}`);
	}

	if (cost > 0) {
		lines.push('', `Cost: ${formatCost(cost)}`);
	}

	return lines.join('\n');
}

function formatDenyReason(decision: InputReviewDecision): string {
	const alternative = decision.saferAlternative === undefined ? '' : ` Safer alternative: ${decision.saferAlternative}.`;
	return `Agent Review denied this tool call: ${decision.rationale}.${alternative} ${noWorkaroundGuidance}`;
}

function blockAndRecord(deps: Deps, context: ExtensionContext, spec: BlockSpec): ToolCallEventResult {
	deps.state.tally.blocked += 1;
	deps.state.lastInputReview = {
		toolName: spec.toolName,
		verdict: spec.verdict,
		rationale: spec.rationale,
		cost: spec.cost,
		...((spec.saferAlternative !== undefined) && {saferAlternative: spec.saferAlternative}),
	};

	const circuit = deps.state.tracker.recordDenied();

	recordReviewLog(deps.pi, context, {
		kind: 'block',
		summary: spec.summary,
		detail: formatDetail(spec.summary, spec.toolName, spec.rationale, spec.cost, spec.saferAlternative),
	});
	updateStatusBar(context, deps.state);

	const suffixParts: string[] = [];
	if (spec.cost > 0) {
		suffixParts.push(`Review cost: ${formatCost(spec.cost)}.`);
	}

	if (circuit.tripped && circuit.reason !== undefined) {
		suffixParts.push(circuit.reason);
	}

	const suffix = suffixParts.length > 0 ? ` ${suffixParts.join(' ')}` : '';
	return {block: true, reason: `${spec.reason}${suffix}`};
}

function allowFast(deps: Deps, context: ExtensionContext, toolName: string, verdict: 'fast-allow' | 'session-allow', rationale: string): undefined {
	deps.state.tracker.recordAllowed();
	deps.state.tally.allowed += 1;
	deps.state.lastInputReview = {
		toolName, verdict, rationale, cost: 0,
	};
	updateStatusBar(context, deps.state);
	return undefined;
}

function allowWithLog(
	deps: Deps,
	context: ExtensionContext,
	entry: {toolName: string; verdict: 'allow' | 'user-allow' | 'user-allow-session'; summary: string; rationale: string; cost: number; isAsked: boolean},
): undefined {
	deps.state.tracker.recordAllowed();
	if (entry.isAsked) {
		deps.state.tally.asked += 1;
	} else {
		deps.state.tally.allowed += 1;
	}

	deps.state.lastInputReview = {
		toolName: entry.toolName,
		verdict: entry.verdict,
		rationale: entry.rationale,
		cost: entry.cost,
	};
	recordReviewLog(deps.pi, context, {
		kind: 'info',
		summary: entry.summary,
		detail: formatDetail(entry.summary, entry.toolName, entry.rationale, entry.cost),
	});
	updateStatusBar(context, deps.state);
	return undefined;
}

function resolveEscalationOutcome(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	review: {decision: InputReviewDecision; cost: number},
	outcome: Awaited<ReturnType<typeof promptUserEscalation>>,
): ToolCallEventResult | undefined {
	switch (outcome.action) {
		case 'aborted': {
			return {block: true, reason: 'Agent Review stopped because the turn was aborted.'};
		}

		case 'allow-once': {
			allowWithLog(deps, context, {
				toolName: event.toolName,
				verdict: 'user-allow',
				summary: `User allowed once: ${event.toolName}`,
				rationale: review.decision.rationale,
				cost: review.cost,
				isAsked: true,
			});
			return undefined;
		}

		case 'allow-session': {
			deps.state.allowlist.add(outcome.rule);
			allowWithLog(deps, context, {
				toolName: event.toolName,
				verdict: 'user-allow-session',
				summary: `User allowed for session: ${outcome.rule.label}`,
				rationale: review.decision.rationale,
				cost: review.cost,
				isAsked: true,
			});
			return undefined;
		}

		case 'deny': {
			return blockAndRecord(deps, context, {
				toolName: event.toolName,
				verdict: 'user-deny',
				summary: `User denied: ${event.toolName}`,
				rationale: review.decision.rationale,
				reason: `User declined this tool call (${review.decision.rationale}). Do not retry or work around it; choose a safer alternative or stop.`,
				cost: review.cost,
				saferAlternative: review.decision.saferAlternative,
			});
		}
	}
}

async function handleAsk(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	decision: InputReviewDecision,
	cost: number,
): Promise<ToolCallEventResult | undefined> {
	if (!context.hasUI) {
		return blockAndRecord(deps, context, {
			toolName: event.toolName,
			verdict: 'deny',
			summary: `Blocked (no UI): ${event.toolName}`,
			rationale: decision.rationale,
			reason: `Agent Review requires user approval for ${event.toolName}, but no interactive UI is available: ${decision.rationale}.`,
			cost,
			saferAlternative: decision.saferAlternative,
		});
	}

	const sessionRule = deriveSessionRule(event.toolName, event.input, context.cwd);
	const outcome = await promptUserEscalation(context, {
		toolName: event.toolName,
		input: event.input,
		rationale: decision.rationale,
		saferAlternative: decision.saferAlternative,
		sessionRule,
	});
	return resolveEscalationOutcome(deps, event, context, {decision, cost}, outcome);
}

async function handleLlmDecision(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	decision: InputReviewDecision,
	cost: number,
): Promise<ToolCallEventResult | undefined> {
	switch (decision.decision) {
		case 'allow': {
			allowWithLog(deps, context, {
				toolName: event.toolName,
				verdict: 'allow',
				summary: `Allowed: ${event.toolName}`,
				rationale: decision.rationale,
				cost,
				isAsked: false,
			});
			return undefined;
		}

		case 'deny': {
			return blockAndRecord(deps, context, {
				toolName: event.toolName,
				verdict: 'deny',
				summary: `Denied: ${event.toolName}`,
				rationale: decision.rationale,
				reason: formatDenyReason(decision),
				cost,
				saferAlternative: decision.saferAlternative,
			});
		}

		case 'ask': {
			return handleAsk(deps, event, context, decision, cost);
		}
	}
}

function checkDeterministicPolicy(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
): {handled: true; result: ToolCallEventResult | undefined} | {handled: false} {
	const call = {toolName: event.toolName, input: event.input, cwd: context.cwd};
	const gate = checkSecretGate(call);
	if (gate.action === 'deny') {
		return {
			handled: true,
			result: blockAndRecord(deps, context, {
				toolName: event.toolName,
				verdict: 'hard-deny',
				summary: `Hard-denied: ${event.toolName}`,
				rationale: gate.reason,
				reason: `Agent Review blocked this tool call: ${gate.reason}`,
				cost: 0,
			}),
		};
	}

	const matchedRule = deps.state.allowlist.matches(call);
	if (matchedRule !== undefined) {
		allowFast(deps, context, event.toolName, 'session-allow', `Matched session rule: ${matchedRule.label}`);
		return {handled: true, result: undefined};
	}

	if (isSafeLocalRead(call)) {
		allowFast(deps, context, event.toolName, 'fast-allow', 'Workspace-local read-only operation.');
		return {handled: true, result: undefined};
	}

	return {handled: false};
}

export function createToolCallHandler(pi: ExtensionAPI, state: RuntimeState) {
	const deps: Deps = {pi, state};
	return async (event: ToolCallEvent, context: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		if (!state.isReviewEnabled) {
			return undefined;
		}

		const configResult = await loadConfigFromPath(configPath);
		if (!configResult.ok) {
			const reason = `Agent Review blocked this tool call: invalid config (${configResult.error}).`;
			recordReviewLog(pi, context, {kind: 'block', summary: `Blocked (config): ${event.toolName}`, detail: reason});
			updateStatusBar(context, state);
			return {block: true, reason};
		}

		if (!configResult.value.review.input) {
			return undefined;
		}

		const trip = state.tracker.isTripped();
		if (trip.tripped) {
			context.abort();
			return {block: true, reason: trip.reason};
		}

		const policy = checkDeterministicPolicy(deps, event, context);
		if (policy.handled) {
			return policy.result;
		}

		const review = await reviewToolCall(context, configResult.value, {toolName: event.toolName, input: event.input, cwd: context.cwd});
		state.sessionCost += review.cost;

		if (!review.ok) {
			if (review.aborted === true) {
				return {block: true, reason: 'Agent Review stopped because the turn was aborted.'};
			}

			return blockAndRecord(deps, context, {
				toolName: event.toolName,
				verdict: 'failure',
				summary: `Reviewer failed: ${event.toolName}`,
				rationale: review.error,
				reason: `Agent Review blocked this tool call because review failed: ${review.error}`,
				cost: review.cost,
			});
		}

		return handleLlmDecision(deps, event, context, review.value, review.cost);
	};
}
