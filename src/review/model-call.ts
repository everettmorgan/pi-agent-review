import {
	type Api,
	type Message,
	type Model,
	type Tool,
	type ToolCall,
} from '@earendil-works/pi-ai';
import {complete} from '@earendil-works/pi-ai/compat';
import type {AgentReviewConfig} from '../config.ts';
import {isNonEmptyString} from '../shared/guards.ts';
import {joinTextParts} from '../shared/messages.ts';
import type {ParseResult} from './decision.ts';
import {forcedToolChoice} from './tool-support.ts';

export type ReviewerContext = {
	model: Model<Api> | undefined;
	modelRegistry: {
		getApiKeyAndHeaders(model: Model<Api>): Promise<{ok: true; apiKey?: string; headers?: Record<string, string>} | {ok: false; error: string}>;
		find(provider: string, model: string): Model<Api> | undefined;
	};
	signal?: AbortSignal;
};

export type ModelCallResult<T> = {
	ok: true;
	value: T;
	cost: number;
} | {
	ok: false;
	error: string;
	cost: number;
	aborted?: boolean;
};

export type ModelCall<T> = {
	systemPrompt: string;
	messages: Message[];
	tool: Tool;
	parseToolArguments: (args: unknown) => ParseResult<T>;
	parseTextFallback?: (text: string) => ParseResult<T>;
};

export type ResolvedReviewerModel = {
	model: Model<Api>;
	apiKey?: string;
	headers?: Record<string, string>;
};

type ResolveResult = {ok: true; value: ResolvedReviewerModel} | {ok: false; error: string};

type TimeoutHandle = {
	signal: AbortSignal;
	isTimedOut: () => boolean;
	isParentAborted: () => boolean;
	cleanup: () => void;
};

function reviewCost(response: {usage?: {cost?: {total?: number}}}): number {
	return response.usage?.cost?.total ?? 0;
}

export function formatCost(cost: number): string {
	return `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}

export function extractTextResponse(response: {content: Array<{type: string; text?: string}>}): string {
	return joinTextParts(response.content).trim();
}

function selectModel(context: ReviewerContext, config: AgentReviewConfig): Model<Api> | undefined {
	if (config.reviewer.provider === 'current' && config.reviewer.model === 'current') {
		return context.model;
	}

	return context.modelRegistry.find(config.reviewer.provider, config.reviewer.model);
}

function hasUsableHeaders(headers: Record<string, string> | undefined): boolean {
	return headers !== undefined && Object.keys(headers).length > 0;
}

export async function resolveReviewerModel(context: ReviewerContext, config: AgentReviewConfig): Promise<ResolveResult> {
	const model = selectModel(context, config);
	if (model === undefined) {
		return {ok: false, error: `Reviewer model ${config.reviewer.provider}/${config.reviewer.model} is unavailable.`};
	}

	const auth = await context.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		return {ok: false, error: `Reviewer auth failed: ${auth.error}`};
	}

	const hasApiKey = isNonEmptyString(auth.apiKey);
	if (!hasApiKey && !hasUsableHeaders(auth.headers)) {
		return {ok: false, error: 'Reviewer API key is missing.'};
	}

	return {
		ok: true,
		value: {
			model,
			...((hasApiKey) && {apiKey: auth.apiKey}),
			...((auth.headers !== undefined) && {headers: auth.headers}),
		},
	};
}

export function createTimeoutSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): TimeoutHandle {
	const controller = new AbortController();
	let isTimedOut = false;
	let isParentAborted = false;

	const timeout = setTimeout(() => {
		isTimedOut = true;
		controller.abort();
	}, timeoutMs);

	const abortFromParent = () => {
		isParentAborted = true;
		controller.abort();
	};

	if (parentSignal?.aborted === true) {
		isParentAborted = true;
		controller.abort();
	} else {
		parentSignal?.addEventListener('abort', abortFromParent, {once: true});
	}

	return {
		signal: controller.signal,
		isTimedOut: () => isTimedOut,
		isParentAborted: () => isParentAborted,
		cleanup() {
			clearTimeout(timeout);
			parentSignal?.removeEventListener('abort', abortFromParent);
		},
	};
}

type CompleteResponse = Awaited<ReturnType<typeof complete>>;

function parseAbortedResponse<T>(cost: number, timeout: TimeoutHandle): ModelCallResult<T> {
	if (timeout.isParentAborted() && !timeout.isTimedOut()) {
		return {
			ok: false,
			error: 'Review aborted.',
			cost,
			aborted: true,
		};
	}

	const label = timeout.isTimedOut() ? 'timed out' : 'aborted';
	return {ok: false, error: `Reviewer request ${label}.`, cost};
}

function parseToolOrText<T>(response: CompleteResponse, call: ModelCall<T>, cost: number): ModelCallResult<T> {
	const toolCall = response.content.find((part): part is ToolCall => part.type === 'toolCall' && part.name === call.tool.name);
	if (toolCall !== undefined) {
		const result = call.parseToolArguments(toolCall.arguments);
		return result.ok ? {ok: true, value: result.value, cost} : {ok: false, error: result.error, cost};
	}

	const textResult = call.parseTextFallback?.(extractTextResponse(response));
	if (textResult?.ok === true) {
		return {ok: true, value: textResult.value, cost};
	}

	const rawText = extractTextResponse(response).slice(0, 200);
	const contentTypes = response.content.map(part => part.type).join(', ');
	return {
		ok: false,
		error: `Reviewer did not call the ${call.tool.name} tool (stopReason: ${response.stopReason}, content: ${contentTypes}). Text: ${rawText === '' ? '(empty)' : rawText}.`,
		cost,
	};
}

function parseResponse<T>(response: CompleteResponse, call: ModelCall<T>, cost: number, timeout: TimeoutHandle): ModelCallResult<T> {
	if (response.stopReason === 'aborted') {
		return parseAbortedResponse(cost, timeout);
	}

	if (response.stopReason === 'error') {
		return {ok: false, error: `Reviewer request failed (error): ${response.errorMessage ?? 'unknown error'}`, cost};
	}

	return parseToolOrText(response, call, cost);
}

export async function callResolvedModel<T>(
	resolved: ResolvedReviewerModel,
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
	call: ModelCall<T>,
): Promise<ModelCallResult<T>> {
	const timeout = createTimeoutSignal(parentSignal, timeoutMs);
	const toolChoice = forcedToolChoice(resolved.model);

	try {
		const response = await complete(
			resolved.model,
			{systemPrompt: call.systemPrompt, messages: call.messages, tools: [call.tool]},
			{
				...((resolved.apiKey !== undefined) && {apiKey: resolved.apiKey}),
				...((resolved.headers !== undefined) && {headers: resolved.headers}),
				maxTokens: 4096,
				signal: timeout.signal,
				...((toolChoice !== undefined) && {toolChoice}),
			},
		);
		return parseResponse(response, call, reviewCost(response), timeout);
	} catch (error: unknown) {
		if (timeout.isParentAborted() && !timeout.isTimedOut()) {
			return {
				ok: false,
				error: 'Review aborted.',
				cost: 0,
				aborted: true,
			};
		}

		const message = error instanceof Error ? error.message : String(error);
		return {ok: false, error: `Reviewer request failed: ${message}`, cost: 0};
	} finally {
		timeout.cleanup();
	}
}

export async function callReviewModel<T>(context: ReviewerContext, config: AgentReviewConfig, call: ModelCall<T>): Promise<ModelCallResult<T>> {
	const resolved = await resolveReviewerModel(context, config);
	if (!resolved.ok) {
		return {ok: false, error: resolved.error, cost: 0};
	}

	return callResolvedModel(resolved.value, context.signal, config.review.timeoutMs, call);
}
