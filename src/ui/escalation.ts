import type {ExtensionUIDialogOptions} from '@earendil-works/pi-coding-agent';
import {stringify} from 'safe-stable-stringify';
import type {SessionRule} from '../policy/session-allowlist.ts';
import {isRecord} from '../shared/guards.ts';

export type EscalationOutcome =
	| {action: 'allow-once'}
	| {action: 'allow-session'; rule: SessionRule}
	| {action: 'allow-project'; rule: SessionRule; pattern: string}
	| {action: 'deny'; note?: string}
	| {action: 'aborted'};

export type EscalationContext = {
	cwd: string;
	signal?: AbortSignal;
	ui: {
		select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
		input?(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
	};
};

export type EscalationParams = {
	toolName: string;
	input: unknown;
	rationale: string;
	saferAlternative?: string;
	sessionRule: SessionRule;
	canPersistProject?: boolean;
	promptTimeoutMs?: number;
};

type BuiltOptions = {
	options: string[];
	allowOnce: string;
	allowSession: string;
	allowProject: string | undefined;
	denyWithNote: string | undefined;
	projectPattern: string | undefined;
};

// eslint-disable-next-line no-control-regex, regexp/no-control-character, regexp/no-obscure-range
const ansiPattern = /\u{1B}\[[0-9;?]*[ -\/]*[@-~]/gv;
// eslint-disable-next-line no-control-regex, regexp/no-control-character
const controlPattern = /[\u{0}-\u{8}\v\f\u{E}-\u{1F}\u{7F}]/gv;

function escapeRegexLiteral(text: string): string {
	// eslint-disable-next-line no-useless-escape, regexp/no-useless-escape
	return text.replaceAll(/[\$\(\)\*\+\.\?\[\\\]\^\{\|\}]/gv, String.raw`\$&`);
}

const bashPrefixTail = String.raw`(?:\s+[^\n\r$&();<>` + '`|]*)?$';

export function deriveProjectRulePattern(rule: SessionRule): string | undefined {
	switch (rule.kind) {
		case 'bash-prefix': {
			return `^(?:bash|powershell):${escapeRegexLiteral(rule.prefix)}${bashPrefixTail}`;
		}

		case 'bash-exact': {
			return `^(?:bash|powershell):${escapeRegexLiteral(rule.command)}$`;
		}

		case 'tool-dir': {
			return `^${escapeRegexLiteral(rule.toolName)}:${escapeRegexLiteral(rule.directory)}(?:/|$)`;
		}

		case 'tool': {
			return `^${escapeRegexLiteral(rule.toolName)}$`;
		}
	}
}

export function sanitizeDisplayText(text: string, maxLength: number): string {
	const cleaned = text
		.replaceAll(ansiPattern, '')
		.replaceAll(controlPattern, '')
		.trim();
	if (cleaned.length <= maxLength) {
		return cleaned;
	}

	return `${cleaned.slice(0, maxLength)}…`;
}

function previewWithTruncation(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}

	return `${text.slice(0, maxChars)}\n[truncated ${String(text.length - maxChars)} chars]`;
}

function formatWritePreview(input: Record<string, unknown>): string {
	const filePath = typeof input.path === 'string' ? input.path : '(unknown path)';
	const content = typeof input.content === 'string' ? input.content : '';
	const lineCount = content === '' ? 0 : content.split('\n').length;
	const snippet = previewWithTruncation(sanitizeDisplayText(content, 240), 240);
	return `${filePath} (${String(content.length)} chars, ${String(lineCount)} lines)\n${snippet}`;
}

function formatEditPreview(input: Record<string, unknown>): string {
	const filePath = typeof input.path === 'string' ? input.path : '(unknown path)';
	if (Array.isArray(input.edits)) {
		return `${filePath} (${String(input.edits.length)} edits)`;
	}

	const oldSnippet = typeof input.oldText === 'string' ? sanitizeDisplayText(input.oldText, 120) : '';
	const newSnippet = typeof input.newText === 'string' ? sanitizeDisplayText(input.newText, 120) : '';
	return `${filePath}\n- ${oldSnippet}\n+ ${newSnippet}`;
}

export function formatArgsPreview(toolName: string, input: unknown): string {
	if (isRecord(input) && (toolName === 'bash' || toolName === 'powershell') && typeof input.command === 'string') {
		return previewWithTruncation(input.command.replaceAll(ansiPattern, '').replaceAll(controlPattern, ''), 2000);
	}

	if (isRecord(input) && toolName === 'write') {
		return formatWritePreview(input);
	}

	if (isRecord(input) && toolName === 'edit') {
		return formatEditPreview(input);
	}

	const serialized = stringify(input) ?? 'null';
	return previewWithTruncation(serialized.replaceAll(ansiPattern, '').replaceAll(controlPattern, ''), 800);
}

function buildDialogOptions(signal: AbortSignal | undefined, timeoutMs: number | undefined): ExtensionUIDialogOptions {
	// Include blockedKind for pi v1.x hosts; pi 0.80.x ignores unknown dialog options.
	const options: ExtensionUIDialogOptions & {blockedKind?: 'permission'} = {
		blockedKind: 'permission',
		...((signal !== undefined) && {signal}),
		...((timeoutMs !== undefined && timeoutMs > 0) && {timeout: timeoutMs}),
	};
	return options;
}

function buildEscalationTitle(cwd: string, params: EscalationParams): string {
	const safeTool = sanitizeDisplayText(params.toolName, 80);
	const safeCwd = sanitizeDisplayText(cwd, 200);
	const safeWhy = sanitizeDisplayText(params.rationale, 400);
	const lines = [
		`Agent Review: allow ${safeTool}?`,
		`Tool: ${safeTool}`,
		`Cwd: ${safeCwd}`,
		`Args: ${formatArgsPreview(params.toolName, params.input)}`,
		`Why: ${safeWhy}`,
	];

	if (params.saferAlternative !== undefined) {
		lines.push(`Safer alternative: ${sanitizeDisplayText(params.saferAlternative, 300)}`);
	}

	return lines.join('\n');
}

function buildOptions(params: EscalationParams, hasInput: boolean): BuiltOptions {
	const label = sanitizeDisplayText(params.sessionRule.label, 120);
	const allowOnce = 'Allow once';
	const allowSession = `Allow for session: ${label}`;
	const projectPattern = params.canPersistProject === true ? deriveProjectRulePattern(params.sessionRule) : undefined;
	const allowProject = projectPattern === undefined ? undefined : `Allow for project: ${label}`;
	const denyWithNote = hasInput ? 'Deny with note...' : undefined;
	const options = [allowOnce, allowSession];
	if (allowProject !== undefined) {
		options.push(allowProject);
	}

	options.push('Deny');
	if (denyWithNote !== undefined) {
		options.push(denyWithNote);
	}

	return {
		options, allowOnce, allowSession, allowProject, denyWithNote, projectPattern,
	};
}

async function resolveDenyWithNote(
	context: EscalationContext,
	dialogOptions: ExtensionUIDialogOptions,
): Promise<EscalationOutcome> {
	const note = await context.ui.input?.('Guidance for the agent (why you declined):', 'e.g. run against staging instead', dialogOptions);
	const trimmed = note?.trim();
	return trimmed !== undefined && trimmed !== '' ? {action: 'deny', note: trimmed} : {action: 'deny'};
}

function resolveAllowChoice(params: EscalationParams, built: BuiltOptions, choice: string | undefined): EscalationOutcome | undefined {
	if (choice === built.allowOnce) {
		return {action: 'allow-once'};
	}

	if (choice === built.allowSession) {
		return {action: 'allow-session', rule: params.sessionRule};
	}

	if (choice !== undefined && choice === built.allowProject && built.projectPattern !== undefined) {
		return {action: 'allow-project', rule: params.sessionRule, pattern: built.projectPattern};
	}

	return undefined;
}

async function resolveChoice(
	context: EscalationContext,
	params: EscalationParams,
	built: BuiltOptions,
	choice: string | undefined,
	dialogOptions: ExtensionUIDialogOptions,
): Promise<EscalationOutcome> {
	const allowed = resolveAllowChoice(params, built, choice);
	if (allowed !== undefined) {
		return allowed;
	}

	if (choice !== undefined && choice === built.denyWithNote) {
		return resolveDenyWithNote(context, dialogOptions);
	}

	return choice === undefined && context.signal?.aborted === true ? {action: 'aborted'} : {action: 'deny'};
}

export async function promptUserEscalation(context: EscalationContext, params: EscalationParams): Promise<EscalationOutcome> {
	const built = buildOptions(params, typeof context.ui.input === 'function');
	const dialogOptions = buildDialogOptions(context.signal, params.promptTimeoutMs);
	const choice = await context.ui.select(
		buildEscalationTitle(context.cwd, params),
		built.options,
		dialogOptions,
	);
	return resolveChoice(context, params, built, choice, dialogOptions);
}
