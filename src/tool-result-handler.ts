import type {
	ExtensionAPI,
	ExtensionContext,
	ToolResultEvent,
} from '@earendil-works/pi-coding-agent';
import {configPath, loadConfigFromPath} from './config.ts';
import {formatCost} from './review/model-call.ts';
import {reviewToolOutput} from './review/output-reviewer.ts';
import type {RuntimeState} from './runtime-state.ts';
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

function formatLeakLabels(categories: readonly string[]): string {
	return categories.length > 0 ? ` [${categories.join(', ')}]` : '';
}

function handleOutputOutcome(
	pi: ExtensionAPI,
	state: RuntimeState,
	context: ExtensionContext,
	toolName: string,
	review: Awaited<ReturnType<typeof reviewToolOutput>>,
): WithheldResult | undefined {
	if (!review.ok) {
		if (review.aborted === true) {
			return withheldResult('Agent Review withheld this tool output because the turn was aborted during output review.');
		}

		state.tally.blocked += 1;
		recordReviewLog(pi, context, {
			kind: 'block',
			summary: `Output withheld: ${toolName}`,
			detail: `Output review withheld ${toolName}: could not inspect (${review.error}).\n\nCost: ${formatCost(review.cost)}`,
		});
		updateStatusBar(context, state);
		return withheldResult(`Agent Review withheld this tool output because it could not be inspected (${review.error}). The output was not exposed.`);
	}

	if (review.chunksReviewed === 0) {
		return undefined;
	}

	state.lastOutputReview = {
		toolName,
		containsSensitive: review.value.containsSensitive,
		rationale: review.value.rationale,
		categories: review.value.categories,
		chunksReviewed: review.chunksReviewed,
		cost: review.cost,
	};

	if (review.value.containsSensitive) {
		const labels = formatLeakLabels(review.value.categories);
		state.tally.blocked += 1;
		recordReviewLog(pi, context, {
			kind: 'block',
			summary: `Output blocked: ${toolName}${labels}`,
			detail: [
				`Output review blocked ${toolName}: sensitive data detected${labels}: ${review.value.rationale}`,
				'',
				`Chunks reviewed: ${String(review.chunksReviewed)}`,
				`Cost: ${formatCost(review.cost)}`,
			].join('\n'),
		});
		updateStatusBar(context, state);
		context.abort();
		const message = [
			`Agent Review blocked this tool output because it appears to contain sensitive information${labels}: ${review.value.rationale}.`,
			'Execution has been stopped. Do not attempt to retrieve or transmit this data.',
		].join(' ');
		return withheldResult(message);
	}

	state.tally.allowed += 1;
	updateStatusBar(context, state);
	return undefined;
}

export function createToolResultHandler(pi: ExtensionAPI, state: RuntimeState) {
	return async (event: ToolResultEvent, context: ExtensionContext): Promise<WithheldResult | undefined> => {
		if (!state.isReviewEnabled) {
			return undefined;
		}

		const configResult = await loadConfigFromPath(configPath);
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

		if (!configResult.value.review.output) {
			return undefined;
		}

		const review = await reviewToolOutput(context, configResult.value, {
			toolName: event.toolName,
			content: event.content,
			structuredContent: readStructuredContent(event),
			isError: event.isError,
		});
		state.sessionCost += review.cost;
		return handleOutputOutcome(pi, state, context, event.toolName, review);
	};
}
