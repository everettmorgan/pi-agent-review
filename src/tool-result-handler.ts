import type {
	ExtensionAPI,
	ExtensionContext,
	ToolResultEvent,
} from '@earendil-works/pi-coding-agent';
import {appendAuditEntry} from './audit/audit-log.ts';
import {getGlobalConfigPath, loadEffectiveConfig} from './config.ts';
import {scanOutputDeterministic} from './policy/output-scanner.ts';
import {formatCost} from './review/model-call.ts';
import {reviewToolOutput} from './review/output-reviewer.ts';
import type {RuntimeState} from './runtime-state.ts';
import {extractToolOutput} from './shared/messages.ts';
import {recordReviewLog, updateStatusBar} from './ui/review-log.ts';

type StructuredResultEvent = ToolResultEvent & {
	structuredContent?: unknown;
};

type WithheldResult = {
	isError: true;
	content: Array<{type: 'text'; text: string}>;
	details: Record<string, never>;
	structuredContent?: undefined;
};

const builtinTools = new Set(['read', 'ls', 'find', 'grep', 'write', 'edit', 'bash', 'powershell']);

// Pi's emitToolResult ignores details: undefined and leaves original details intact;
// returning {} overwrites them in both pi 0.80.x and 1.x. Omitting structuredContent
// while replacing content causes pi 1.x to delete any prior structuredContent.
function withheldResult(text: string): WithheldResult {
	return {
		isError: true,
		content: [{type: 'text', text}],
		details: {},
	};
}

function readStructuredContent(event: ToolResultEvent): unknown {
	return (event as StructuredResultEvent).structuredContent;
}

function isProjectTrustedSafe(context: ExtensionContext): boolean {
	const candidate = context as {isProjectTrusted?: () => boolean};
	return typeof candidate.isProjectTrusted === 'function' && candidate.isProjectTrusted();
}

function formatLeakLabels(categories: readonly string[]): string {
	return categories.length > 0 ? ` [${categories.join(', ')}]` : '';
}

function writeOutputAudit(state: RuntimeState, auditEnabled: boolean, entry: {
	toolName: string;
	stage: string;
	verdict: string;
	categories: string[];
	chunksReviewed: number;
	cost: number;
}): void {
	if (auditEnabled) {
		void appendAuditEntry(state.sessionId, {kind: 'output', ...entry});
	}
}

function blockLeak(
	pi: ExtensionAPI,
	state: RuntimeState,
	context: ExtensionContext,
	info: {toolName: string; categories: string[]; rationale: string; chunksReviewed: number; cost: number; stage: string; auditEnabled: boolean},
): WithheldResult {
	const labels = formatLeakLabels(info.categories);
	state.tally.blocked += 1;
	state.lastOutputReview = {
		toolName: info.toolName,
		containsSensitive: true,
		rationale: info.rationale,
		categories: info.categories,
		chunksReviewed: info.chunksReviewed,
		cost: info.cost,
	};
	recordReviewLog(pi, context, {
		kind: 'block',
		summary: `Output blocked: ${info.toolName}${labels}`,
		detail: [
			`Output review blocked ${info.toolName}: sensitive data detected${labels}: ${info.rationale}`,
			'',
			`Chunks reviewed: ${String(info.chunksReviewed)}`,
			`Cost: ${formatCost(info.cost)}`,
		].join('\n'),
	});
	updateStatusBar(context, state);
	writeOutputAudit(state, info.auditEnabled, {
		toolName: info.toolName,
		stage: info.stage,
		verdict: 'blocked',
		categories: info.categories,
		chunksReviewed: info.chunksReviewed,
		cost: info.cost,
	});

	context.abort();
	const message = [
		`Agent Review blocked this tool output because it appears to contain sensitive information${labels}: ${info.rationale}.`,
		'Execution has been stopped. Do not attempt to retrieve or transmit this data.',
	].join(' ');
	return withheldResult(message);
}

function handleOutputFailure(
	pi: ExtensionAPI,
	state: RuntimeState,
	context: ExtensionContext,
	info: {toolName: string; auditEnabled: boolean},
	review: Extract<Awaited<ReturnType<typeof reviewToolOutput>>, {ok: false}>,
): WithheldResult {
	if (review.aborted === true) {
		return withheldResult('Agent Review withheld this tool output because the turn was aborted during output review.');
	}

	state.tally.blocked += 1;
	recordReviewLog(pi, context, {
		kind: 'block',
		summary: `Output withheld: ${info.toolName}`,
		detail: `Output review withheld ${info.toolName}: could not inspect (${review.error}).\n\nCost: ${formatCost(review.cost)}`,
	});
	updateStatusBar(context, state);
	writeOutputAudit(state, info.auditEnabled, {
		toolName: info.toolName,
		stage: 'output-llm',
		verdict: 'withheld-error',
		categories: [],
		chunksReviewed: review.chunksReviewed,
		cost: review.cost,
	});
	return withheldResult(`Agent Review withheld this tool output because it could not be inspected (${review.error}). The output was not exposed.`);
}

function handleOutputOutcome(
	pi: ExtensionAPI,
	state: RuntimeState,
	context: ExtensionContext,
	info: {toolName: string; auditEnabled: boolean},
	review: Awaited<ReturnType<typeof reviewToolOutput>>,
): WithheldResult | undefined {
	if (!review.ok) {
		return handleOutputFailure(pi, state, context, info, review);
	}

	if (review.chunksReviewed === 0) {
		return undefined;
	}

	if (review.value.containsSensitive) {
		return blockLeak(pi, state, context, {
			toolName: info.toolName,
			categories: review.value.categories,
			rationale: review.value.rationale,
			chunksReviewed: review.chunksReviewed,
			cost: review.cost,
			stage: 'output-llm',
			auditEnabled: info.auditEnabled,
		});
	}

	state.lastOutputReview = {
		toolName: info.toolName,
		containsSensitive: false,
		rationale: review.value.rationale,
		categories: review.value.categories,
		chunksReviewed: review.chunksReviewed,
		cost: review.cost,
	};
	state.tally.allowed += 1;
	updateStatusBar(context, state);
	writeOutputAudit(state, info.auditEnabled, {
		toolName: info.toolName,
		stage: 'output-llm',
		verdict: 'clean',
		categories: [],
		chunksReviewed: review.chunksReviewed,
		cost: review.cost,
	});
	return undefined;
}

function evaluateDeterministicMode(
	pi: ExtensionAPI,
	state: RuntimeState,
	context: ExtensionContext,
	info: {toolName: string; mode: 'deterministic' | 'hybrid' | 'all'; auditEnabled: boolean},
	extracted: ReturnType<typeof extractToolOutput>,
): {handled: true; result: WithheldResult | undefined} | {handled: false} {
	const scan = scanOutputDeterministic(extracted.text);
	if (scan.kind === 'definite-leak' && (info.mode === 'deterministic' || info.mode === 'hybrid')) {
		return {
			handled: true,
			result: blockLeak(pi, state, context, {
				toolName: info.toolName,
				categories: scan.categories,
				rationale: scan.rationale,
				chunksReviewed: 0,
				cost: 0,
				stage: 'output-deterministic',
				auditEnabled: info.auditEnabled,
			}),
		};
	}

	if (info.mode === 'deterministic') {
		return {handled: true, result: undefined};
	}

	if (info.mode === 'hybrid' && scan.kind === 'clean' && extracted.images.length === 0 && builtinTools.has(info.toolName)) {
		return {handled: true, result: undefined};
	}

	return {handled: false};
}

export function createToolResultHandler(pi: ExtensionAPI, state: RuntimeState) {
	return async (event: ToolResultEvent, context: ExtensionContext): Promise<WithheldResult | undefined> => {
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
			state.tally.blocked += 1;
			recordReviewLog(pi, context, {
				kind: 'block',
				summary: `Output withheld: ${event.toolName}`,
				detail: `Output review withheld ${event.toolName}: invalid config (${configResult.error}).`,
			});
			updateStatusBar(context, state);
			return withheldResult(`Agent Review withheld this tool output because configuration is invalid (${configResult.error}). The output was not exposed.`);
		}

		const config = configResult.value;
		const mode = config.review.outputMode;
		if (mode === 'off') {
			return undefined;
		}

		const structuredContent = readStructuredContent(event);
		const extracted = extractToolOutput(event.content, structuredContent);
		const fast = evaluateDeterministicMode(pi, state, context, {
			toolName: event.toolName, mode, auditEnabled: config.review.audit,
		}, extracted);
		if (fast.handled) {
			return fast.result;
		}

		const review = await reviewToolOutput(context, config, {
			toolName: event.toolName,
			content: event.content,
			structuredContent,
			isError: event.isError,
		});
		state.sessionCost += review.cost;
		return handleOutputOutcome(pi, state, context, {toolName: event.toolName, auditEnabled: config.review.audit}, review);
	};
}
