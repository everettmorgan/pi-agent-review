import {
	access,
	mkdir,
	readFile,
	writeFile,
} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {errorMessage, isNonEmptyString, isRecord} from './shared/guards.ts';

export type ReviewConfig = {
	input: boolean;
	output: boolean;
	timeoutMs: number;
	consecutiveDenialLimit: number;
	rollingDenialLimit: number;
	maxOutputChunks: number;
};

export type ReviewerConfig = {
	provider: string;
	model: string;
};

export type AgentReviewConfig = {
	review: ReviewConfig;
	reviewer: ReviewerConfig;
};

export type ReviewScope = {
	input?: boolean;
	output?: boolean;
};

export type ConfigResult = {ok: true; value: AgentReviewConfig} | {ok: false; error: string};

export const configPath = path.join(homedir(), '.pi', 'agent', 'agent-review', 'config.json');

export const defaultConfig: AgentReviewConfig = {
	review: {
		input: true,
		output: true,
		timeoutMs: 30_000,
		consecutiveDenialLimit: 3,
		rollingDenialLimit: 10,
		maxOutputChunks: 8,
	},
	reviewer: {
		provider: 'current',
		model: 'current',
	},
};

async function exists(filePath: string): Promise<boolean> {
	try {
		await access(filePath);
		return true;
	} catch {
		return false;
	}
}

function validateBoolean(value: unknown, fieldPath: string): {ok: true; value: boolean} | {ok: false; error: string} {
	return typeof value === 'boolean'
		? {ok: true, value}
		: {ok: false, error: `${fieldPath} must be a boolean`};
}

function validatePositiveInteger(value: unknown, fieldPath: string): {ok: true; value: number} | {ok: false; error: string} {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
		? {ok: true, value}
		: {ok: false, error: `${fieldPath} must be a positive integer`};
}

function validateNonEmptyString(value: unknown, fieldPath: string): {ok: true; value: string} | {ok: false; error: string} {
	return isNonEmptyString(value)
		? {ok: true, value: value.trim()}
		: {ok: false, error: `${fieldPath} must be a non-empty string`};
}

function resolveStageFlag(
	review: Record<string, unknown>,
	key: 'input' | 'output',
	legacyKey: 'reviewInput' | 'reviewOutput',
	fallback: boolean,
): {ok: true; value: boolean} | {ok: false; error: string} {
	const raw = review[key] === undefined ? review[legacyKey] : review[key];
	if (raw === undefined) {
		return {ok: true, value: fallback};
	}

	return validateBoolean(raw, `review.${key}`);
}

function resolvePositiveInt(review: Record<string, unknown>, key: keyof ReviewConfig, fallback: number): {ok: true; value: number} | {ok: false; error: string} {
	const raw = review[key];
	if (raw === undefined) {
		return {ok: true, value: fallback};
	}

	return validatePositiveInteger(raw, `review.${key}`);
}

function parseReviewSection(raw: unknown): {ok: true; value: ReviewConfig} | {ok: false; error: string} {
	if (raw === undefined) {
		return {ok: true, value: {...defaultConfig.review}};
	}

	if (!isRecord(raw)) {
		return {ok: false, error: 'review must be an object'};
	}

	const input = resolveStageFlag(raw, 'input', 'reviewInput', defaultConfig.review.input);
	if (!input.ok) {
		return input;
	}

	const output = resolveStageFlag(raw, 'output', 'reviewOutput', defaultConfig.review.output);
	if (!output.ok) {
		return output;
	}

	const timeoutMs = resolvePositiveInt(raw, 'timeoutMs', defaultConfig.review.timeoutMs);
	if (!timeoutMs.ok) {
		return timeoutMs;
	}

	const consecutiveDenialLimit = resolvePositiveInt(raw, 'consecutiveDenialLimit', defaultConfig.review.consecutiveDenialLimit);
	if (!consecutiveDenialLimit.ok) {
		return consecutiveDenialLimit;
	}

	const rollingDenialLimit = resolvePositiveInt(raw, 'rollingDenialLimit', defaultConfig.review.rollingDenialLimit);
	if (!rollingDenialLimit.ok) {
		return rollingDenialLimit;
	}

	const maxOutputChunks = resolvePositiveInt(raw, 'maxOutputChunks', defaultConfig.review.maxOutputChunks);
	if (!maxOutputChunks.ok) {
		return maxOutputChunks;
	}

	return {
		ok: true,
		value: {
			input: input.value,
			output: output.value,
			timeoutMs: timeoutMs.value,
			consecutiveDenialLimit: consecutiveDenialLimit.value,
			rollingDenialLimit: rollingDenialLimit.value,
			maxOutputChunks: maxOutputChunks.value,
		},
	};
}

function parseReviewerSection(raw: unknown): {ok: true; value: ReviewerConfig} | {ok: false; error: string} {
	if (raw === undefined) {
		return {ok: true, value: {...defaultConfig.reviewer}};
	}

	if (!isRecord(raw)) {
		return {ok: false, error: 'reviewer must be an object'};
	}

	const provider = raw.provider === undefined
		? {ok: true as const, value: defaultConfig.reviewer.provider}
		: validateNonEmptyString(raw.provider, 'reviewer.provider');
	if (!provider.ok) {
		return provider;
	}

	const model = raw.model === undefined
		? {ok: true as const, value: defaultConfig.reviewer.model}
		: validateNonEmptyString(raw.model, 'reviewer.model');
	if (!model.ok) {
		return model;
	}

	return {
		ok: true,
		value: {provider: provider.value, model: model.value},
	};
}

function parseConfigObject(parsed: unknown): ConfigResult {
	if (!isRecord(parsed)) {
		return {ok: false, error: 'Config root must be a JSON object'};
	}

	const review = parseReviewSection(parsed.review);
	if (!review.ok) {
		return review;
	}

	const reviewer = parseReviewerSection(parsed.reviewer);
	if (!reviewer.ok) {
		return reviewer;
	}

	return {ok: true, value: {review: review.value, reviewer: reviewer.value}};
}

export async function loadConfigFromPath(filePath: string): Promise<ConfigResult> {
	if (!(await exists(filePath))) {
		return {ok: true, value: defaultConfig};
	}

	try {
		const raw = await readFile(filePath, 'utf8');
		return parseConfigObject(JSON.parse(raw));
	} catch (error: unknown) {
		return {ok: false, error: `Invalid config at ${filePath}: ${errorMessage(error)}`};
	}
}

function parseModelSpec(spec: string): {ok: true; value: ReviewerConfig} | {ok: false; error: string} {
	const trimmed = spec.trim();
	if (trimmed === 'current') {
		return {ok: true, value: {provider: 'current', model: 'current'}};
	}

	const slash = trimmed.indexOf('/');
	if (slash === -1) {
		return {ok: false, error: 'Reviewer model must be "current" or "provider/model".'};
	}

	const provider = trimmed.slice(0, slash).trim();
	const model = trimmed.slice(slash + 1).trim();
	if (provider === '' || model === '') {
		return {ok: false, error: 'Reviewer model must be "current" or "provider/model" with non-empty provider and model.'};
	}

	return {ok: true, value: {provider, model}};
}

export async function setReviewerModel(filePath: string, spec: string): Promise<ConfigResult> {
	const parsed = parseModelSpec(spec);
	if (!parsed.ok) {
		return parsed;
	}

	const base = await loadConfigOrDefault(filePath);
	return writeConfig(filePath, {...base, reviewer: parsed.value});
}

export async function setReviewScope(filePath: string, scope: ReviewScope): Promise<ConfigResult> {
	const base = await loadConfigOrDefault(filePath);
	return writeConfig(filePath, {
		...base,
		review: {
			...base.review,
			input: scope.input ?? base.review.input,
			output: scope.output ?? base.review.output,
		},
	});
}

async function loadConfigOrDefault(filePath: string): Promise<AgentReviewConfig> {
	const current = await loadConfigFromPath(filePath);
	return current.ok ? current.value : defaultConfig;
}

async function writeConfig(filePath: string, config: AgentReviewConfig): Promise<ConfigResult> {
	try {
		await mkdir(path.dirname(filePath), {recursive: true});
		await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
		return {ok: true, value: config};
	} catch (error: unknown) {
		return {ok: false, error: `Failed to write config at ${filePath}: ${errorMessage(error)}`};
	}
}
