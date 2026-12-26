import {
	access,
	mkdir,
	readFile,
	writeFile,
} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {compileRulePattern} from './policy/user-rules.ts';
import {errorMessage, isNonEmptyString, isRecord} from './shared/guards.ts';

export type OutputMode = 'off' | 'deterministic' | 'hybrid' | 'all';
export type CodemodeNestedPolicy = 'full' | 'rules-only';

export type ReviewConfig = {
	input: boolean;
	output: boolean;
	outputMode: OutputMode;
	timeoutMs: number;
	promptTimeoutMs: number;
	consecutiveDenialLimit: number;
	rollingDenialLimit: number;
	maxOutputChunks: number;
	codemodeNestedCalls: CodemodeNestedPolicy;
	toggleShortcut: string;
	audit: boolean;
};

export type ReviewerConfig = {
	provider: string;
	model: string;
	fallbacks: string[];
	byProvider: Record<string, string>;
	minConfidence?: number;
	disableThinking: boolean;
};

export type PolicyConfig = {
	builtinDenyFloor: boolean;
	allow: string[];
	deny: string[];
	denyPaths: string[];
	ignoreTools: string[];
	allowIntents: string[];
	denyIntents: string[];
	allowExternalReadDirs: string[];
	allowTempDir: boolean;
};

export type AutoGuardConfig = {
	review: ReviewConfig;
	reviewer: ReviewerConfig;
	policy: PolicyConfig;
};

export type ReviewScope = {
	input?: boolean;
	output?: boolean;
	outputMode?: OutputMode;
	audit?: boolean;
	builtinDenyFloor?: boolean;
};

export type ConfigResult = {ok: true; value: AutoGuardConfig} | {ok: false; error: string};

export type EffectiveConfigResult = {
	ok: true;
	value: AutoGuardConfig;
	sources: {
		globalPath: string;
		projectPath?: string;
		isProjectLoaded: boolean;
	};
} | {ok: false; error: string};

type FieldResult<T> = {ok: true; value: T} | {ok: false; error: string};

const validOutputModes = new Set<string>(['off', 'deterministic', 'hybrid', 'all']);
const validCodemodePolicies = new Set<string>(['full', 'rules-only']);

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const custom = env.PI_CODING_AGENT_DIR;
	if (isNonEmptyString(custom)) {
		return path.resolve(custom.trim());
	}

	return path.join(homedir(), '.pi', 'agent');
}

export function getGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(resolveAgentDir(env), 'auto-guard', 'config.json');
}

export function getLegacyGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(resolveAgentDir(env), 'agent-review', 'config.json');
}

export function getProjectConfigPath(cwd: string): string {
	return path.join(path.resolve(cwd), '.pi', 'auto-guard.json');
}

export function getLegacyProjectConfigPath(cwd: string): string {
	return path.join(path.resolve(cwd), '.pi', 'agent-review.json');
}

export const configPath = getGlobalConfigPath();

export const defaultConfig: AutoGuardConfig = {
	review: {
		input: true,
		output: true,
		outputMode: 'hybrid',
		timeoutMs: 30_000,
		promptTimeoutMs: 600_000,
		consecutiveDenialLimit: 3,
		rollingDenialLimit: 10,
		maxOutputChunks: 8,
		codemodeNestedCalls: 'full',
		toggleShortcut: 'ctrl+shift+a',
		audit: false,
	},
	reviewer: {
		provider: 'current',
		model: 'current',
		fallbacks: [],
		byProvider: {},
		disableThinking: true,
	},
	policy: {
		builtinDenyFloor: true,
		allow: [],
		deny: [],
		denyPaths: [],
		ignoreTools: [],
		allowIntents: [],
		denyIntents: [],
		allowExternalReadDirs: [],
		allowTempDir: true,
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

function validateBoolean(value: unknown, fieldPath: string): FieldResult<boolean> {
	return typeof value === 'boolean'
		? {ok: true, value}
		: {ok: false, error: `${fieldPath} must be a boolean`};
}

function validatePositiveInteger(value: unknown, fieldPath: string): FieldResult<number> {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
		? {ok: true, value}
		: {ok: false, error: `${fieldPath} must be a positive integer`};
}

function validateNonNegativeInteger(value: unknown, fieldPath: string): FieldResult<number> {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
		? {ok: true, value}
		: {ok: false, error: `${fieldPath} must be a non-negative integer`};
}

function validateNonEmptyString(value: unknown, fieldPath: string): FieldResult<string> {
	return isNonEmptyString(value)
		? {ok: true, value: value.trim()}
		: {ok: false, error: `${fieldPath} must be a non-empty string`};
}

function validateStringArray(value: unknown, fieldPath: string): FieldResult<string[]> {
	if (!Array.isArray(value) || value.some(item => !isNonEmptyString(item))) {
		return {ok: false, error: `${fieldPath} must be an array of non-empty strings`};
	}

	return {ok: true, value: value.map(item => (item as string).trim())};
}

function validateRegexArray(value: unknown, fieldPath: string): FieldResult<string[]> {
	const list = validateStringArray(value, fieldPath);
	if (!list.ok) {
		return list;
	}

	for (const pattern of list.value) {
		const compiled = compileRulePattern(pattern);
		if (!compiled.ok) {
			return {ok: false, error: `${fieldPath}: ${compiled.error}`};
		}
	}

	return list;
}

function validateModelSpecString(value: unknown, fieldPath: string): FieldResult<string> {
	const str = validateNonEmptyString(value, fieldPath);
	if (!str.ok) {
		return str;
	}

	const parsed = parseModelSpec(str.value);
	return parsed.ok ? str : {ok: false, error: `${fieldPath}: ${parsed.error}`};
}

function resolveOptionalBoolean(record: Record<string, unknown>, key: string, fallback: boolean, prefix: string): FieldResult<boolean> {
	const raw = record[key];
	return raw === undefined ? {ok: true, value: fallback} : validateBoolean(raw, `${prefix}.${key}`);
}

function resolveStageFlag(
	review: Record<string, unknown>,
	key: 'input' | 'output',
	legacyKey: 'reviewInput' | 'reviewOutput',
	fallback: boolean,
): FieldResult<boolean> {
	const raw = review[key] === undefined ? review[legacyKey] : review[key];
	return raw === undefined ? {ok: true, value: fallback} : validateBoolean(raw, `review.${key}`);
}

function resolveOutputMode(review: Record<string, unknown>, legacyOutput: boolean): FieldResult<OutputMode> {
	const raw = review.outputMode;
	if (raw === undefined) {
		return {ok: true, value: legacyOutput ? 'hybrid' : 'off'};
	}

	if (typeof raw !== 'string' || !validOutputModes.has(raw)) {
		return {ok: false, error: 'review.outputMode must be "off", "deterministic", "hybrid", or "all"'};
	}

	return {ok: true, value: raw as OutputMode};
}

function resolvePositiveInt(review: Record<string, unknown>, key: keyof ReviewConfig, fallback: number): FieldResult<number> {
	const raw = review[key];
	return raw === undefined ? {ok: true, value: fallback} : validatePositiveInteger(raw, `review.${key}`);
}

function parseReviewNumbers(raw: Record<string, unknown>): FieldResult<Pick<ReviewConfig, 'timeoutMs' | 'promptTimeoutMs' | 'consecutiveDenialLimit' | 'rollingDenialLimit' | 'maxOutputChunks'>> {
	const timeoutMs = resolvePositiveInt(raw, 'timeoutMs', defaultConfig.review.timeoutMs);
	if (!timeoutMs.ok) {
		return timeoutMs;
	}

	const promptTimeoutMs = raw.promptTimeoutMs === undefined
		? {ok: true as const, value: defaultConfig.review.promptTimeoutMs}
		: validateNonNegativeInteger(raw.promptTimeoutMs, 'review.promptTimeoutMs');
	if (!promptTimeoutMs.ok) {
		return promptTimeoutMs;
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
			timeoutMs: timeoutMs.value,
			promptTimeoutMs: promptTimeoutMs.value,
			consecutiveDenialLimit: consecutiveDenialLimit.value,
			rollingDenialLimit: rollingDenialLimit.value,
			maxOutputChunks: maxOutputChunks.value,
		},
	};
}

function parseReviewMisc(raw: Record<string, unknown>): FieldResult<Pick<ReviewConfig, 'codemodeNestedCalls' | 'toggleShortcut' | 'audit'>> {
	const codemode = raw.codemodeNestedCalls ?? defaultConfig.review.codemodeNestedCalls;
	if (typeof codemode !== 'string' || !validCodemodePolicies.has(codemode)) {
		return {ok: false, error: 'review.codemodeNestedCalls must be "full" or "rules-only"'};
	}

	const rawShortcut = raw.toggleShortcut;
	if (rawShortcut !== undefined && typeof rawShortcut !== 'string') {
		return {ok: false, error: 'review.toggleShortcut must be a string'};
	}

	const audit = resolveOptionalBoolean(raw, 'audit', defaultConfig.review.audit, 'review');
	if (!audit.ok) {
		return audit;
	}

	return {
		ok: true,
		value: {
			codemodeNestedCalls: codemode as CodemodeNestedPolicy,
			toggleShortcut: rawShortcut === undefined ? defaultConfig.review.toggleShortcut : rawShortcut.trim(),
			audit: audit.value,
		},
	};
}

function parseReviewSection(raw: unknown): FieldResult<ReviewConfig> {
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

	const outputFlag = resolveStageFlag(raw, 'output', 'reviewOutput', defaultConfig.review.output);
	if (!outputFlag.ok) {
		return outputFlag;
	}

	const outputMode = resolveOutputMode(raw, outputFlag.value);
	if (!outputMode.ok) {
		return outputMode;
	}

	const numbers = parseReviewNumbers(raw);
	if (!numbers.ok) {
		return numbers;
	}

	const misc = parseReviewMisc(raw);
	if (!misc.ok) {
		return misc;
	}

	return {
		ok: true,
		value: {
			input: input.value,
			output: outputMode.value !== 'off',
			outputMode: outputMode.value,
			...numbers.value,
			...misc.value,
		},
	};
}

function parseByProvider(raw: unknown): FieldResult<Record<string, string>> {
	if (raw === undefined) {
		return {ok: true, value: {}};
	}

	if (!isRecord(raw)) {
		return {ok: false, error: 'reviewer.byProvider must be an object'};
	}

	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		const spec = validateModelSpecString(value, `reviewer.byProvider.${key}`);
		if (!spec.ok) {
			return spec;
		}

		out[key] = spec.value;
	}

	return {ok: true, value: out};
}

function parseFallbacks(raw: unknown): FieldResult<string[]> {
	if (raw === undefined) {
		return {ok: true, value: []};
	}

	const list = validateStringArray(raw, 'reviewer.fallbacks');
	if (!list.ok) {
		return list;
	}

	for (const entry of list.value) {
		const parsed = parseModelSpec(entry);
		if (!parsed.ok) {
			return {ok: false, error: `reviewer.fallbacks: ${parsed.error}`};
		}
	}

	return list;
}

function parseMinConfidence(raw: unknown): FieldResult<number | undefined> {
	if (raw === undefined || raw === null) {
		return {ok: true, value: undefined};
	}

	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
		return {ok: false, error: 'reviewer.minConfidence must be a number between 0 and 1'};
	}

	return {ok: true, value: raw};
}

function parseReviewerIdentity(raw: Record<string, unknown>): FieldResult<Pick<ReviewerConfig, 'provider' | 'model'>> {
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

	return {ok: true, value: {provider: provider.value, model: model.value}};
}

function parseReviewerSection(raw: unknown): FieldResult<ReviewerConfig> {
	if (raw === undefined) {
		return {ok: true, value: {...defaultConfig.reviewer, fallbacks: [], byProvider: {}}};
	}

	if (!isRecord(raw)) {
		return {ok: false, error: 'reviewer must be an object'};
	}

	const identity = parseReviewerIdentity(raw);
	if (!identity.ok) {
		return identity;
	}

	const fallbacks = parseFallbacks(raw.fallbacks);
	if (!fallbacks.ok) {
		return fallbacks;
	}

	const byProvider = parseByProvider(raw.byProvider);
	if (!byProvider.ok) {
		return byProvider;
	}

	const minConfidence = parseMinConfidence(raw.minConfidence);
	if (!minConfidence.ok) {
		return minConfidence;
	}

	const disableThinking = resolveOptionalBoolean(raw, 'disableThinking', defaultConfig.reviewer.disableThinking, 'reviewer');
	if (!disableThinking.ok) {
		return disableThinking;
	}

	return {
		ok: true,
		value: {
			...identity.value,
			fallbacks: fallbacks.value,
			byProvider: byProvider.value,
			...((minConfidence.value !== undefined) && {minConfidence: minConfidence.value}),
			disableThinking: disableThinking.value,
		},
	};
}

function resolveOptionalStringArray(raw: Record<string, unknown>, key: string): FieldResult<string[]> {
	const value = raw[key];
	return value === undefined ? {ok: true, value: []} : validateStringArray(value, `policy.${key}`);
}

function resolveOptionalRegexArray(raw: Record<string, unknown>, key: string): FieldResult<string[]> {
	const value = raw[key];
	return value === undefined ? {ok: true, value: []} : validateRegexArray(value, `policy.${key}`);
}

function parsePolicyArrays(raw: Record<string, unknown>): FieldResult<Pick<PolicyConfig, 'allow' | 'deny' | 'denyPaths' | 'ignoreTools' | 'allowIntents' | 'denyIntents' | 'allowExternalReadDirs'>> {
	const allow = resolveOptionalRegexArray(raw, 'allow');
	if (!allow.ok) {
		return allow;
	}

	const deny = resolveOptionalRegexArray(raw, 'deny');
	if (!deny.ok) {
		return deny;
	}

	const denyPaths = resolveOptionalStringArray(raw, 'denyPaths');
	if (!denyPaths.ok) {
		return denyPaths;
	}

	const ignoreTools = resolveOptionalStringArray(raw, 'ignoreTools');
	if (!ignoreTools.ok) {
		return ignoreTools;
	}

	const allowIntents = resolveOptionalStringArray(raw, 'allowIntents');
	if (!allowIntents.ok) {
		return allowIntents;
	}

	const denyIntents = resolveOptionalStringArray(raw, 'denyIntents');
	if (!denyIntents.ok) {
		return denyIntents;
	}

	const allowExternalReadDirs = resolveOptionalStringArray(raw, 'allowExternalReadDirs');
	if (!allowExternalReadDirs.ok) {
		return allowExternalReadDirs;
	}

	return {
		ok: true,
		value: {
			allow: allow.value,
			deny: deny.value,
			denyPaths: denyPaths.value,
			ignoreTools: ignoreTools.value,
			allowIntents: allowIntents.value,
			denyIntents: denyIntents.value,
			allowExternalReadDirs: allowExternalReadDirs.value,
		},
	};
}

function parsePolicySection(raw: unknown): FieldResult<PolicyConfig> {
	if (raw === undefined) {
		return {
			ok: true,
			value: {
				builtinDenyFloor: true,
				allow: [],
				deny: [],
				denyPaths: [],
				ignoreTools: [],
				allowIntents: [],
				denyIntents: [],
				allowExternalReadDirs: [],
				allowTempDir: true,
			},
		};
	}

	if (!isRecord(raw)) {
		return {ok: false, error: 'policy must be an object'};
	}

	const builtinDenyFloor = resolveOptionalBoolean(raw, 'builtinDenyFloor', defaultConfig.policy.builtinDenyFloor, 'policy');
	if (!builtinDenyFloor.ok) {
		return builtinDenyFloor;
	}

	const allowTempDir = resolveOptionalBoolean(raw, 'allowTempDir', defaultConfig.policy.allowTempDir, 'policy');
	if (!allowTempDir.ok) {
		return allowTempDir;
	}

	const arrays = parsePolicyArrays(raw);
	if (!arrays.ok) {
		return arrays;
	}

	return {
		ok: true,
		value: {
			builtinDenyFloor: builtinDenyFloor.value,
			...arrays.value,
			allowTempDir: allowTempDir.value,
		},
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

	const policy = parsePolicySection(parsed.policy);
	if (!policy.ok) {
		return policy;
	}

	return {ok: true, value: {review: review.value, reviewer: reviewer.value, policy: policy.value}};
}

export async function loadConfigFromPath(filePath: string): Promise<ConfigResult> {
	if (!(await exists(filePath))) {
		return {ok: true, value: structuredClone(defaultConfig)};
	}

	try {
		const raw = await readFile(filePath, 'utf8');
		return parseConfigObject(JSON.parse(raw));
	} catch (error: unknown) {
		return {ok: false, error: `Invalid config at ${filePath}: ${errorMessage(error)}`};
	}
}

const outputModeRank: Record<OutputMode, number> = {
	off: 0,
	deterministic: 1,
	hybrid: 2,
	all: 3,
};

type ProjectExplicitFlags = {
	hasInput: boolean;
	outputMode?: OutputMode;
	hasBuiltinDenyFloor: boolean;
	hasAllowTempDir: boolean;
};

type ParsedProjectResult =
	| {ok: true; value: AutoGuardConfig; explicit: ProjectExplicitFlags}
	| {ok: false; error: string};

function pickStricterOutputMode(baseMode: OutputMode, projectMode: OutputMode | undefined): OutputMode {
	if (projectMode === undefined) {
		return baseMode;
	}

	return outputModeRank[projectMode] > outputModeRank[baseMode] ? projectMode : baseMode;
}

function hasDefinedKey(record: Record<string, unknown> | undefined, keys: readonly string[]): boolean {
	return record !== undefined && keys.some(key => record[key] !== undefined);
}

function readProjectExplicitFlags(parsed: unknown, config: AutoGuardConfig): ProjectExplicitFlags {
	if (!isRecord(parsed)) {
		return {hasInput: false, hasBuiltinDenyFloor: false, hasAllowTempDir: false};
	}

	const review = isRecord(parsed.review) ? parsed.review : undefined;
	const policy = isRecord(parsed.policy) ? parsed.policy : undefined;
	const hasOutputSetting = hasDefinedKey(review, ['outputMode', 'output', 'reviewOutput']);
	return {
		hasInput: hasDefinedKey(review, ['input', 'reviewInput']),
		...(hasOutputSetting && {outputMode: config.review.outputMode}),
		hasBuiltinDenyFloor: hasDefinedKey(policy, ['builtinDenyFloor']),
		hasAllowTempDir: hasDefinedKey(policy, ['allowTempDir']),
	};
}

async function loadProjectConfigFromPath(filePath: string): Promise<ParsedProjectResult> {
	try {
		const raw = await readFile(filePath, 'utf8');
		const parsed: unknown = JSON.parse(raw);
		const validated = parseConfigObject(parsed);
		if (!validated.ok) {
			return validated;
		}

		return {
			ok: true,
			value: validated.value,
			explicit: readProjectExplicitFlags(parsed, validated.value),
		};
	} catch (error: unknown) {
		return {ok: false, error: `Invalid config at ${filePath}: ${errorMessage(error)}`};
	}
}

function dedupeUnion(base: readonly string[], extra: readonly string[]): string[] {
	return [...new Set([...base, ...extra])];
}

function mergeProjectConfig(base: AutoGuardConfig, project: AutoGuardConfig, explicit: ProjectExplicitFlags): AutoGuardConfig {
	// Anti-weakening merge: project config may tighten security or add allow entries,
	// and omitted fields keep the global setting untouched.
	const outputMode = pickStricterOutputMode(base.review.outputMode, explicit.outputMode);
	return {
		review: {
			...base.review,
			input: explicit.hasInput && project.review.input ? true : base.review.input,
			outputMode,
			output: outputMode !== 'off',
		},
		reviewer: {...base.reviewer},
		policy: {
			builtinDenyFloor: explicit.hasBuiltinDenyFloor && project.policy.builtinDenyFloor ? true : base.policy.builtinDenyFloor,
			allow: dedupeUnion(base.policy.allow, project.policy.allow),
			deny: dedupeUnion(base.policy.deny, project.policy.deny),
			denyPaths: dedupeUnion(base.policy.denyPaths, project.policy.denyPaths),
			ignoreTools: dedupeUnion(base.policy.ignoreTools, project.policy.ignoreTools),
			allowIntents: dedupeUnion(base.policy.allowIntents, project.policy.allowIntents),
			denyIntents: dedupeUnion(base.policy.denyIntents, project.policy.denyIntents),
			allowExternalReadDirs: dedupeUnion(base.policy.allowExternalReadDirs, project.policy.allowExternalReadDirs),
			allowTempDir: explicit.hasAllowTempDir && !project.policy.allowTempDir ? false : base.policy.allowTempDir,
		},
	};
}

export function parseModelSpec(spec: string): FieldResult<{provider: string; model: string}> {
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

async function resolveExistingPath(primaryPath: string, legacyPath: string): Promise<string> {
	if (await exists(primaryPath)) {
		return primaryPath;
	}

	if (await exists(legacyPath)) {
		return legacyPath;
	}

	return primaryPath;
}

export async function loadResolvedGlobalConfig(env: NodeJS.ProcessEnv = process.env): Promise<ConfigResult> {
	const filePath = await resolveExistingPath(getGlobalConfigPath(env), getLegacyGlobalConfigPath(env));
	return loadConfigFromPath(filePath);
}

export async function loadEffectiveConfig(options: {
	cwd: string;
	isProjectTrusted: boolean;
	globalPath?: string;
	modelOverride?: string;
}): Promise<EffectiveConfigResult> {
	const globalFile = options.globalPath ?? await resolveExistingPath(getGlobalConfigPath(), getLegacyGlobalConfigPath());
	const globalResult = await loadConfigFromPath(globalFile);
	if (!globalResult.ok) {
		return globalResult;
	}

	let effective = globalResult.value;
	let isProjectLoaded = false;
	const projectFile = await resolveExistingPath(getProjectConfigPath(options.cwd), getLegacyProjectConfigPath(options.cwd));

	if (options.isProjectTrusted && (await exists(projectFile))) {
		const projectResult = await loadProjectConfigFromPath(projectFile);
		if (!projectResult.ok) {
			return projectResult;
		}

		effective = mergeProjectConfig(effective, projectResult.value, projectResult.explicit);
		isProjectLoaded = true;
	}

	if (isNonEmptyString(options.modelOverride)) {
		const parsedOverride = parseModelSpec(options.modelOverride);
		if (!parsedOverride.ok) {
			return parsedOverride;
		}

		effective = {
			...effective,
			reviewer: {
				...effective.reviewer,
				provider: parsedOverride.value.provider,
				model: parsedOverride.value.model,
			},
		};
	}

	return {
		ok: true,
		value: effective,
		sources: {
			globalPath: globalFile,
			...(isProjectLoaded && {projectPath: projectFile}),
			isProjectLoaded,
		},
	};
}

export async function setReviewerModel(filePath: string, spec: string): Promise<ConfigResult> {
	const parsed = parseModelSpec(spec);
	if (!parsed.ok) {
		return parsed;
	}

	const base = await loadConfigOrDefault(filePath);
	return writeConfig(filePath, {
		...base,
		reviewer: {
			...base.reviewer,
			provider: parsed.value.provider,
			model: parsed.value.model,
		},
	});
}

export async function setReviewScope(filePath: string, scope: ReviewScope): Promise<ConfigResult> {
	const base = await loadConfigOrDefault(filePath);
	const nextOutputMode = scope.outputMode ?? (scope.output === undefined ? base.review.outputMode : (scope.output ? 'hybrid' : 'off'));
	return writeConfig(filePath, {
		...base,
		review: {
			...base.review,
			input: scope.input ?? base.review.input,
			outputMode: nextOutputMode,
			output: nextOutputMode !== 'off',
			audit: scope.audit ?? base.review.audit,
		},
		policy: {
			...base.policy,
			builtinDenyFloor: scope.builtinDenyFloor ?? base.policy.builtinDenyFloor,
		},
	});
}

async function readRawProjectObject(projectFile: string): Promise<FieldResult<Record<string, unknown>>> {
	if (!(await exists(projectFile))) {
		return {ok: true, value: {}};
	}

	try {
		const raw = await readFile(projectFile, 'utf8');
		const parsed: unknown = JSON.parse(raw);
		const validated = parseConfigObject(parsed);
		if (!validated.ok) {
			return validated;
		}

		return isRecord(parsed) ? {ok: true, value: parsed} : {ok: false, error: 'Config root must be a JSON object'};
	} catch (error: unknown) {
		return {ok: false, error: `Invalid config at ${projectFile}: ${errorMessage(error)}`};
	}
}

export async function appendProjectAllowRule(cwd: string, regexPattern: string): Promise<ConfigResult> {
	const compiled = compileRulePattern(regexPattern);
	if (!compiled.ok) {
		return compiled;
	}

	const projectFile = getProjectConfigPath(cwd);
	const existing = await readRawProjectObject(projectFile);
	if (!existing.ok) {
		return existing;
	}

	const rawPolicy = isRecord(existing.value.policy) ? existing.value.policy : {};
	const currentAllow = Array.isArray(rawPolicy.allow)
		? rawPolicy.allow.filter((entry): entry is string => typeof entry === 'string')
		: [];
	const nextRaw: Record<string, unknown> = {
		...existing.value,
		policy: {
			...rawPolicy,
			allow: dedupeUnion(currentAllow, [regexPattern]),
		},
	};
	const validated = parseConfigObject(nextRaw);
	if (!validated.ok) {
		return validated;
	}

	try {
		await mkdir(path.dirname(projectFile), {recursive: true});
		await writeFile(projectFile, `${JSON.stringify(nextRaw, null, 2)}\n`, 'utf8');
		return validated;
	} catch (error: unknown) {
		return {ok: false, error: `Failed to write config at ${projectFile}: ${errorMessage(error)}`};
	}
}

async function loadConfigOrDefault(filePath: string): Promise<AutoGuardConfig> {
	const current = await loadConfigFromPath(filePath);
	return current.ok ? current.value : structuredClone(defaultConfig);
}

async function writeConfig(filePath: string, config: AutoGuardConfig): Promise<ConfigResult> {
	try {
		await mkdir(path.dirname(filePath), {recursive: true});
		await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
		return {ok: true, value: config};
	} catch (error: unknown) {
		return {ok: false, error: `Failed to write config at ${filePath}: ${errorMessage(error)}`};
	}
}
