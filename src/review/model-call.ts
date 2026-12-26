import {
	type Api,
	type Context,
	type Message,
	type Model,
	type ProviderStreamOptions,
	type Tool,
	type ToolCall,
} from '@earendil-works/pi-ai';
import {complete as compatComplete} from '@earendil-works/pi-ai/compat';
import {parseModelSpec, type AgentReviewConfig} from '../config.ts';
import {isNonEmptyString} from '../shared/guards.ts';
import {joinTextParts} from '../shared/messages.ts';
import type {ParseResult} from './decision.ts';
import type {NativeClassifierRegistry} from './native-classifier.ts';
import {disableThinkingOptions, forcedToolChoice} from './tool-support.ts';

type RegistryComplete = (model: Model<Api>, context: Context, options?: ProviderStreamOptions) => Promise<CompleteResponse>;

export type ReviewerContext = {
	model: Model<Api> | undefined;
	modelRegistry: NativeClassifierRegistry & {
		getApiKeyAndHeaders(model: Model<Api>): Promise<{ok: true; apiKey?: string; headers?: Record<string, string>} | {ok: false; error: string}>;
		find(provider: string, model: string): Model<Api> | undefined;
		complete?: RegistryComplete;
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
type ModelSpec = {provider: string; model: string};

type TimeoutHandle = {
	signal: AbortSignal;
	isTimedOut: () => boolean;
	isParentAborted: () => boolean;
	cleanup: () => void;
};

type CompleteResponse = Awaited<ReturnType<typeof compatComplete>>;

const reviewerSessionId = 'agent-review:default';

function reviewCost(response: {usage?: {cost?: {total?: number}}}): number {
	return response.usage?.cost?.total ?? 0;
}

export function formatCost(cost: number): string {
	return `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}

export function extractTextResponse(response: {content: Array<{type: string; text?: string}>}): string {
	return joinTextParts(response.content).trim();
}

export function buildCandidateSpecs(context: ReviewerContext, config: AgentReviewConfig): ModelSpec[] {
	const specs: ModelSpec[] = [];
	const seen = new Set<string>();
	const pushUnique = (spec: ModelSpec) => {
		const key = `${spec.provider}/${spec.model}`;
		if (!seen.has(key)) {
			seen.add(key);
			specs.push(spec);
		}
	};

	const sessionProvider = context.model?.provider;
	const mapped = sessionProvider === undefined ? undefined : config.reviewer.byProvider[sessionProvider];
	if (mapped !== undefined) {
		const parsed = parseModelSpec(mapped);
		if (parsed.ok) {
			pushUnique(parsed.value);
		}
	}

	pushUnique({provider: config.reviewer.provider, model: config.reviewer.model});

	for (const fallback of config.reviewer.fallbacks) {
		const parsed = parseModelSpec(fallback);
		if (parsed.ok) {
			pushUnique(parsed.value);
		}
	}

	return specs;
}

function selectModel(context: ReviewerContext, spec: ModelSpec): Model<Api> | undefined {
	if (spec.provider === 'current' && spec.model === 'current') {
		return context.model;
	}

	return context.modelRegistry.find(spec.provider, spec.model);
}

function hasUsableHeaders(headers: Record<string, string> | undefined): boolean {
	return headers !== undefined && Object.keys(headers).length > 0;
}

export async function resolveModelSpec(context: ReviewerContext, spec: ModelSpec): Promise<ResolveResult> {
	const model = selectModel(context, spec);
	if (model === undefined) {
		return {ok: false, error: `Reviewer model ${spec.provider}/${spec.model} is unavailable.`};
	}

	const auth = await context.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		return {ok: false, error: `Reviewer auth failed: ${auth.error}`};
	}

	const hasApiKey = isNonEmptyString(auth.apiKey);
	if (!hasApiKey && !hasUsableHeaders(auth.headers)) {
		return {ok: false, error: `Reviewer API key is missing for ${model.provider}/${model.id}.`};
	}

	return {
		ok: true,
		value: {
			model,
			...(hasApiKey && {apiKey: auth.apiKey}),
			...((auth.headers !== undefined) && {headers: auth.headers}),
		},
	};
}

export async function resolveReviewerModel(context: ReviewerContext, config: AgentReviewConfig): Promise<ResolveResult> {
	const specs = buildCandidateSpecs(context, config);
	const errors: string[] = [];
	for (const spec of specs) {
		// eslint-disable-next-line no-await-in-loop
		const result = await resolveModelSpec(context, spec);
		if (result.ok) {
			return result;
		}

		errors.push(result.error);
	}

	return {ok: false, error: errors.join(' | ') || 'No reviewer model available.'};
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

function buildCallOptions(
	resolved: ResolvedReviewerModel,
	signal: AbortSignal,
	toolChoice: string | undefined,
	disableThinking: boolean | undefined,
): ProviderStreamOptions {
	const thinkingOpts = disableThinking === false ? {} : disableThinkingOptions(resolved.model);
	return {
		...((resolved.apiKey !== undefined) && {apiKey: resolved.apiKey}),
		...((resolved.headers !== undefined) && {headers: resolved.headers}),
		maxTokens: 4096,
		signal,
		cacheRetention: 'short',
		sessionId: reviewerSessionId,
		...thinkingOpts,
		...((toolChoice !== undefined) && {toolChoice}),
	};
}

export async function callResolvedModel<T>(
	resolved: ResolvedReviewerModel,
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
	call: ModelCall<T>,
	options?: {disableThinking?: boolean; completeFn?: RegistryComplete},
): Promise<ModelCallResult<T>> {
	const timeout = createTimeoutSignal(parentSignal, timeoutMs);
	const toolChoice = forcedToolChoice(resolved.model);
	const completeFn = options?.completeFn ?? compatComplete;

	try {
		const callOptions = buildCallOptions(resolved, timeout.signal, toolChoice, options?.disableThinking);
		const response = await completeFn(
			resolved.model,
			{systemPrompt: call.systemPrompt, messages: call.messages, tools: [call.tool]},
			callOptions,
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

export async function callReviewModel<T>(
	context: ReviewerContext,
	config: AgentReviewConfig,
	call: ModelCall<T>,
	specsOverride?: ModelSpec[],
): Promise<ModelCallResult<T>> {
	const specs = specsOverride ?? buildCandidateSpecs(context, config);
	const completeFn = typeof context.modelRegistry.complete === 'function'
		? context.modelRegistry.complete.bind(context.modelRegistry)
		: undefined;
	const errors: string[] = [];
	let totalCost = 0;

	for (const spec of specs) {
		// eslint-disable-next-line no-await-in-loop
		const resolved = await resolveModelSpec(context, spec);
		if (!resolved.ok) {
			errors.push(resolved.error);
			continue;
		}

		// eslint-disable-next-line no-await-in-loop
		const result = await callResolvedModel(resolved.value, context.signal, config.review.timeoutMs, call, {
			disableThinking: config.reviewer.disableThinking,
			completeFn,
		});
		totalCost += result.cost;
		if (result.ok) {
			return {ok: true, value: result.value, cost: totalCost};
		}

		if (result.aborted === true) {
			return {
				ok: false, error: result.error, cost: totalCost, aborted: true,
			};
		}

		errors.push(result.error);
	}

	return {ok: false, error: errors.join(' | ') || 'No reviewer model available.', cost: totalCost};
}
