import type {
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
} from '@earendil-works/pi-coding-agent';
import {appendAuditEntry} from './audit/audit-log.ts';
import {
	appendProjectAllowRule,
	getGlobalConfigPath,
	loadEffectiveConfig,
	resolveAgentDir,
	type AgentReviewConfig,
} from './config.ts';
import {checkDangerFloor} from './policy/danger-floor.ts';
import {isSafeLocalRead} from './policy/safe-read.ts';
import {checkSecretGate} from './policy/secret-gate.ts';
import {checkSelfProtection} from './policy/self-protection.ts';
import {deriveSessionRule} from './policy/session-allowlist.ts';
import {
	checkDenyPaths,
	compileRules,
	isIgnoredTool,
	matchesCompiledRules,
} from './policy/user-rules.ts';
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

type EventWithParent = ToolCallEvent & {
	parentToolCallId?: string;
};

type BlockSpec = {
	toolName: string;
	toolCallId?: string;
	parentToolCallId?: string;
	stage: string;
	verdict: Extract<InputVerdict, 'self-protect' | 'danger-floor' | 'hard-deny' | 'user-deny-rule' | 'deny' | 'user-deny' | 'failure'>;
	summary: string;
	rationale: string;
	reason: string;
	cost: number;
	saferAlternative?: string;
	userAnswer?: string;
	auditEnabled: boolean;
};

type PolicyOutcome = {handled: true; result: ToolCallEventResult | undefined} | {handled: false};

const noWorkaroundGuidance = 'Do not pursue the same action through workarounds or policy circumvention. Choose a materially safer alternative or stop.';

function isProjectTrustedSafe(context: ExtensionContext): boolean {
	const candidate = context as {isProjectTrusted?: () => boolean};
	return typeof candidate.isProjectTrusted === 'function' && candidate.isProjectTrusted();
}

function getParentToolCallId(event: ToolCallEvent): string | undefined {
	return (event as EventWithParent).parentToolCallId;
}

function getToolCallId(event: ToolCallEvent): string | undefined {
	return (event as {toolCallId?: string}).toolCallId;
}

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

function writeAudit(state: RuntimeState, auditEnabled: boolean, entry: {
	toolName: string;
	toolCallId?: string;
	parentToolCallId?: string;
	stage: string;
	verdict: string;
	rationale: string;
	cost: number;
	userAnswer?: string;
}): void {
	if (auditEnabled) {
		void appendAuditEntry(state.sessionId, {kind: 'input', ...entry});
	}
}

function blockEvent(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	config: AgentReviewConfig,
	spec: Omit<BlockSpec, 'toolName' | 'toolCallId' | 'parentToolCallId' | 'auditEnabled'>,
): ToolCallEventResult {
	return blockAndRecord(deps, context, {
		toolName: event.toolName,
		toolCallId: getToolCallId(event),
		parentToolCallId: getParentToolCallId(event),
		auditEnabled: config.review.audit,
		...spec,
	});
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
	writeAudit(deps.state, spec.auditEnabled, {
		toolName: spec.toolName,
		toolCallId: spec.toolCallId,
		parentToolCallId: spec.parentToolCallId,
		stage: spec.stage,
		verdict: spec.verdict,
		rationale: spec.rationale,
		cost: spec.cost,
		userAnswer: spec.userAnswer,
	});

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

function allowFast(
	deps: Deps,
	context: ExtensionContext,
	event: ToolCallEvent,
	info: {verdict: Extract<InputVerdict, 'fast-allow' | 'session-allow' | 'user-allow-rule' | 'ignored-tool' | 'codemode-fast-allow'>; stage: string; rationale: string; auditEnabled: boolean},
): undefined {
	deps.state.tracker.recordAllowed();
	deps.state.tally.allowed += 1;
	deps.state.lastInputReview = {
		toolName: event.toolName, verdict: info.verdict, rationale: info.rationale, cost: 0,
	};
	updateStatusBar(context, deps.state);
	writeAudit(deps.state, info.auditEnabled, {
		toolName: event.toolName,
		toolCallId: getToolCallId(event),
		parentToolCallId: getParentToolCallId(event),
		stage: info.stage,
		verdict: info.verdict,
		rationale: info.rationale,
		cost: 0,
	});
	return undefined;
}

function allowWithLog(
	deps: Deps,
	context: ExtensionContext,
	event: ToolCallEvent,
	entry: {
		verdict: Extract<InputVerdict, 'allow' | 'user-allow' | 'user-allow-session' | 'user-allow-project'>;
		stage: string;
		summary: string;
		rationale: string;
		cost: number;
		isAsked: boolean;
		auditEnabled: boolean;
		userAnswer?: string;
	},
): undefined {
	deps.state.tracker.recordAllowed();
	if (entry.isAsked) {
		deps.state.tally.asked += 1;
	} else {
		deps.state.tally.allowed += 1;
	}

	deps.state.lastInputReview = {
		toolName: event.toolName,
		verdict: entry.verdict,
		rationale: entry.rationale,
		cost: entry.cost,
	};
	recordReviewLog(deps.pi, context, {
		kind: 'info',
		summary: entry.summary,
		detail: formatDetail(entry.summary, event.toolName, entry.rationale, entry.cost),
	});
	updateStatusBar(context, deps.state);
	writeAudit(deps.state, entry.auditEnabled, {
		toolName: event.toolName,
		toolCallId: getToolCallId(event),
		parentToolCallId: getParentToolCallId(event),
		stage: entry.stage,
		verdict: entry.verdict,
		rationale: entry.rationale,
		cost: entry.cost,
		userAnswer: entry.userAnswer,
	});
	return undefined;
}

async function handleAllowProject(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	review: {decision: InputReviewDecision; cost: number; stage: string; auditEnabled: boolean},
	outcome: Extract<Awaited<ReturnType<typeof promptUserEscalation>>, {action: 'allow-project'}>,
): Promise<undefined> {
	deps.state.allowlist.add(outcome.rule);
	const saved = await appendProjectAllowRule(context.cwd, outcome.pattern);
	const summary = saved.ok
		? `User allowed for project: ${outcome.rule.label}`
		: `User allowed for session (project save failed): ${outcome.rule.label}`;
	allowWithLog(deps, context, event, {
		verdict: 'user-allow-project',
		stage: review.stage,
		summary,
		rationale: saved.ok ? review.decision.rationale : `${review.decision.rationale} (save error: ${saved.error})`,
		cost: review.cost,
		isAsked: true,
		auditEnabled: review.auditEnabled,
		userAnswer: `allow-project:${outcome.rule.label}`,
	});
	return undefined;
}

function handleUserDeny(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	review: {decision: InputReviewDecision; cost: number; stage: string; auditEnabled: boolean},
	note: string | undefined,
): ToolCallEventResult {
	const noteSuffix = note === undefined ? '' : ` User note: ${note}`;
	return blockAndRecord(deps, context, {
		toolName: event.toolName,
		toolCallId: getToolCallId(event),
		parentToolCallId: getParentToolCallId(event),
		stage: review.stage,
		verdict: 'user-deny',
		summary: `User denied: ${event.toolName}`,
		rationale: `${review.decision.rationale}${noteSuffix}`,
		reason: `User declined this tool call (${review.decision.rationale}).${noteSuffix} Do not retry or work around it; choose a safer alternative or stop.`,
		cost: review.cost,
		saferAlternative: review.decision.saferAlternative,
		userAnswer: note === undefined ? 'deny' : `deny:${note}`,
		auditEnabled: review.auditEnabled,
	});
}

async function resolveEscalationOutcome(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	review: {decision: InputReviewDecision; cost: number; stage: string; auditEnabled: boolean},
	outcome: Awaited<ReturnType<typeof promptUserEscalation>>,
): Promise<ToolCallEventResult | undefined> {
	switch (outcome.action) {
		case 'aborted': {
			return {block: true, reason: 'Agent Review stopped because the turn was aborted.'};
		}

		case 'allow-once': {
			allowWithLog(deps, context, event, {
				verdict: 'user-allow',
				stage: review.stage,
				summary: `User allowed once: ${event.toolName}`,
				rationale: review.decision.rationale,
				cost: review.cost,
				isAsked: true,
				auditEnabled: review.auditEnabled,
				userAnswer: 'allow-once',
			});
			return undefined;
		}

		case 'allow-session': {
			deps.state.allowlist.add(outcome.rule);
			allowWithLog(deps, context, event, {
				verdict: 'user-allow-session',
				stage: review.stage,
				summary: `User allowed for session: ${outcome.rule.label}`,
				rationale: review.decision.rationale,
				cost: review.cost,
				isAsked: true,
				auditEnabled: review.auditEnabled,
				userAnswer: `allow-session:${outcome.rule.label}`,
			});
			return undefined;
		}

		case 'allow-project': {
			return handleAllowProject(deps, event, context, review, outcome);
		}

		case 'deny': {
			return handleUserDeny(deps, event, context, review, outcome.note);
		}
	}
}

async function handleAsk(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	config: AgentReviewConfig,
	info: {decision: InputReviewDecision; cost: number; stage: string; isProtectedPath: boolean},
): Promise<ToolCallEventResult | undefined> {
	if (!context.hasUI) {
		return blockEvent(deps, event, context, config, {
			stage: info.stage,
			verdict: 'deny',
			summary: `Blocked (no UI): ${event.toolName}`,
			rationale: info.decision.rationale,
			reason: `Agent Review requires user approval for ${event.toolName}, but no interactive UI is available: ${info.decision.rationale}.`,
			cost: info.cost,
			saferAlternative: info.decision.saferAlternative,
		});
	}

	const sessionRule = deriveSessionRule(event.toolName, event.input, context.cwd);
	const outcome = await promptUserEscalation(context, {
		toolName: event.toolName,
		input: event.input,
		rationale: info.decision.rationale,
		saferAlternative: info.decision.saferAlternative,
		sessionRule,
		canPersistProject: !info.isProtectedPath && isProjectTrustedSafe(context),
		promptTimeoutMs: config.review.promptTimeoutMs,
	});
	return resolveEscalationOutcome(deps, event, context, {
		decision: info.decision, cost: info.cost, stage: info.stage, auditEnabled: config.review.audit,
	}, outcome);
}

function checkLayerZeroAndFloor(deps: Deps, event: ToolCallEvent, context: ExtensionContext, config: AgentReviewConfig): PolicyOutcome {
	const call = {toolName: event.toolName, input: event.input, cwd: context.cwd};
	const selfCheck = checkSelfProtection(call, {agentDir: resolveAgentDir()});
	if (selfCheck.action === 'deny') {
		return {
			handled: true,
			result: blockEvent(deps, event, context, config, {
				stage: 'self-protect',
				verdict: 'self-protect',
				summary: `Self-protected: ${event.toolName}`,
				rationale: selfCheck.reason,
				reason: `Agent Review blocked this tool call: ${selfCheck.reason}`,
				cost: 0,
			}),
		};
	}

	const trip = deps.state.tracker.isTripped();
	if (trip.tripped) {
		context.abort();
		return {handled: true, result: {block: true, reason: trip.reason}};
	}

	const gate = checkSecretGate(call);
	if (gate.action === 'deny') {
		return {
			handled: true,
			result: blockEvent(deps, event, context, config, {
				stage: 'secret-gate', verdict: 'hard-deny', summary: `Hard-denied: ${event.toolName}`, rationale: gate.reason, reason: `Agent Review blocked this tool call: ${gate.reason}`, cost: 0,
			}),
		};
	}

	if (config.policy.builtinDenyFloor) {
		const floor = checkDangerFloor(call);
		if (floor.action === 'deny') {
			return {
				handled: true,
				result: blockEvent(deps, event, context, config, {
					stage: 'danger-floor',
					verdict: 'danger-floor',
					summary: `Danger-floor denied: ${event.toolName}`,
					rationale: floor.reason,
					reason: `Agent Review blocked this tool call: ${floor.reason}`,
					cost: 0,
				}),
			};
		}
	}

	return {handled: false};
}

function checkAllowAndDenyRules(deps: Deps, event: ToolCallEvent, context: ExtensionContext, config: AgentReviewConfig): PolicyOutcome {
	const call = {toolName: event.toolName, input: event.input, cwd: context.cwd};
	const compiled = compileRules(config.policy.allow, config.policy.deny);
	if (!compiled.ok) {
		return {
			handled: true,
			result: blockEvent(deps, event, context, config, {
				stage: 'config',
				verdict: 'failure',
				summary: `Blocked (rules): ${event.toolName}`,
				rationale: compiled.error,
				reason: `Agent Review blocked this tool call: ${compiled.error}`,
				cost: 0,
			}),
		};
	}

	const denyMatch = matchesCompiledRules(call, compiled.value.deny);
	if (denyMatch !== undefined) {
		return {
			handled: true,
			result: blockEvent(deps, event, context, config, {
				stage: 'user-deny',
				verdict: 'user-deny-rule',
				summary: `Rule-denied: ${event.toolName}`,
				rationale: `Matched policy.deny rule ${denyMatch.toString()}.`,
				reason: `Agent Review denied this tool call: matched user deny rule ${denyMatch.toString()}.`,
				cost: 0,
			}),
		};
	}

	const matchedRule = deps.state.allowlist.matches(call);
	if (matchedRule !== undefined) {
		allowFast(deps, context, event, {
			verdict: 'session-allow', stage: 'session-allowlist', rationale: `Matched session rule: ${matchedRule.label}`, auditEnabled: config.review.audit,
		});
		return {handled: true, result: undefined};
	}

	if (isIgnoredTool(event.toolName, config.policy.ignoreTools)) {
		allowFast(deps, context, event, {
			verdict: 'ignored-tool', stage: 'ignore-tools', rationale: 'Tool is exempted by policy.ignoreTools.', auditEnabled: config.review.audit,
		});
		return {handled: true, result: undefined};
	}

	const allowMatch = matchesCompiledRules(call, compiled.value.allow);
	if (allowMatch !== undefined) {
		allowFast(deps, context, event, {
			verdict: 'user-allow-rule', stage: 'user-allow', rationale: `Matched policy.allow rule ${allowMatch.toString()}.`, auditEnabled: config.review.audit,
		});
		return {handled: true, result: undefined};
	}

	return {handled: false};
}

async function checkUserPolicy(deps: Deps, event: ToolCallEvent, context: ExtensionContext, config: AgentReviewConfig): Promise<PolicyOutcome> {
	const call = {toolName: event.toolName, input: event.input, cwd: context.cwd};
	const denyPathHit = checkDenyPaths(call, config.policy.denyPaths);
	if (denyPathHit.matched) {
		const result = await handleAsk(deps, event, context, config, {
			decision: {decision: 'ask', rationale: denyPathHit.reason ?? 'Tool call touches a user-protected path.'},
			cost: 0,
			stage: 'deny-paths',
			isProtectedPath: true,
		});
		return {handled: true, result};
	}

	return checkAllowAndDenyRules(deps, event, context, config);
}

function checkFastPaths(deps: Deps, event: ToolCallEvent, context: ExtensionContext, config: AgentReviewConfig): boolean {
	const call = {toolName: event.toolName, input: event.input, cwd: context.cwd};
	if (isSafeLocalRead(call, {
		allowExternalReadDirs: config.policy.allowExternalReadDirs,
		allowTempDir: config.policy.allowTempDir,
	})) {
		allowFast(deps, context, event, {
			verdict: 'fast-allow', stage: 'safe-read', rationale: 'Workspace-local or allowed read-only operation.', auditEnabled: config.review.audit,
		});
		return true;
	}

	if (getParentToolCallId(event) !== undefined && config.review.codemodeNestedCalls === 'rules-only') {
		allowFast(deps, context, event, {
			verdict: 'codemode-fast-allow', stage: 'codemode-rules-only', rationale: 'Nested codemode call passed deterministic layers.', auditEnabled: config.review.audit,
		});
		return true;
	}

	return false;
}

async function handleLlmDecision(
	deps: Deps,
	event: ToolCallEvent,
	context: ExtensionContext,
	config: AgentReviewConfig,
	result: {decision: InputReviewDecision; cost: number},
): Promise<ToolCallEventResult | undefined> {
	switch (result.decision.decision) {
		case 'allow': {
			allowWithLog(deps, context, event, {
				verdict: 'allow',
				stage: 'classifier',
				summary: `Allowed: ${event.toolName}`,
				rationale: result.decision.rationale,
				cost: result.cost,
				isAsked: false,
				auditEnabled: config.review.audit,
			});
			return undefined;
		}

		case 'deny': {
			return blockEvent(deps, event, context, config, {
				stage: 'classifier',
				verdict: 'deny',
				summary: `Denied: ${event.toolName}`,
				rationale: result.decision.rationale,
				reason: formatDenyReason(result.decision),
				cost: result.cost,
				saferAlternative: result.decision.saferAlternative,
			});
		}

		case 'ask': {
			return handleAsk(deps, event, context, config, {
				decision: result.decision, cost: result.cost, stage: 'classifier', isProtectedPath: false,
			});
		}
	}
}

async function runAutopilotPipeline(deps: Deps, event: ToolCallEvent, context: ExtensionContext, config: AgentReviewConfig): Promise<ToolCallEventResult | undefined> {
	const layerZero = checkLayerZeroAndFloor(deps, event, context, config);
	if (layerZero.handled) {
		return layerZero.result;
	}

	const userPolicy = await checkUserPolicy(deps, event, context, config);
	if (userPolicy.handled) {
		return userPolicy.result;
	}

	if (checkFastPaths(deps, event, context, config)) {
		return undefined;
	}

	const review = await reviewToolCall(context, config, {toolName: event.toolName, input: event.input, cwd: context.cwd});
	deps.state.sessionCost += review.cost;

	if (!review.ok) {
		if (review.aborted === true) {
			return {block: true, reason: 'Agent Review stopped because the turn was aborted.'};
		}

		return blockEvent(deps, event, context, config, {
			stage: 'classifier',
			verdict: 'failure',
			summary: `Reviewer failed: ${event.toolName}`,
			rationale: review.error,
			reason: `Agent Review blocked this tool call because review failed: ${review.error}`,
			cost: review.cost,
		});
	}

	return handleLlmDecision(deps, event, context, config, {decision: review.value, cost: review.cost});
}

export function createToolCallHandler(pi: ExtensionAPI, state: RuntimeState) {
	const deps: Deps = {pi, state};
	return async (event: ToolCallEvent, context: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		if (!state.isReviewEnabled) {
			return undefined;
		}

		const configResult = await loadEffectiveConfig({
			cwd: context.cwd,
			isProjectTrusted: isProjectTrustedSafe(context),
			globalPath: getGlobalConfigPath(),
			modelOverride: state.modelOverride,
		});
		if (!configResult.ok) {
			const reason = `Agent Review blocked this tool call: invalid config (${configResult.error}).`;
			recordReviewLog(pi, context, {kind: 'block', summary: `Blocked (config): ${event.toolName}`, detail: reason});
			updateStatusBar(context, state);
			return {block: true, reason};
		}

		if (!configResult.value.review.input) {
			return undefined;
		}

		return runAutopilotPipeline(deps, event, context, configResult.value);
	};
}
