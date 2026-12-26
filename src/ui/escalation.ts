import type {ExtensionUIDialogOptions} from '@earendil-works/pi-coding-agent';
import {stringify} from 'safe-stable-stringify';
import type {SessionRule} from '../policy/session-allowlist.ts';
import {isRecord} from '../shared/guards.ts';

export type EscalationOutcome =
	| {action: 'allow-once'}
	| {action: 'allow-session'; rule: SessionRule}
	| {action: 'deny'}
	| {action: 'aborted'};

export type EscalationContext = {
	cwd: string;
	signal?: AbortSignal;
	ui: {
		select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
	};
};

export type EscalationParams = {
	toolName: string;
	input: unknown;
	rationale: string;
	saferAlternative?: string;
	sessionRule: SessionRule;
};

// eslint-disable-next-line no-control-regex, regexp/no-control-character, regexp/no-obscure-range
const ansiPattern = /\u{1B}\[[0-9;?]*[ -\/]*[@-~]/gv;
// eslint-disable-next-line no-control-regex, regexp/no-control-character
const controlPattern = /[\u{0}-\u{8}\v\f\u{E}-\u{1F}\u{7F}]/gv;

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

function buildDialogOptions(signal: AbortSignal | undefined): ExtensionUIDialogOptions {
	// Include blockedKind for pi v1.x hosts; pi 0.80.x ignores unknown dialog options.
	const options = {
		blockedKind: 'permission',
		...((signal !== undefined) && {signal}),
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

export async function promptUserEscalation(context: EscalationContext, params: EscalationParams): Promise<EscalationOutcome> {
	const allowOnceOption = 'Allow once';
	const allowSessionOption = `Allow for session: ${sanitizeDisplayText(params.sessionRule.label, 120)}`;
	const denyOption = 'Deny';

	const choice = await context.ui.select(
		buildEscalationTitle(context.cwd, params),
		[allowOnceOption, allowSessionOption, denyOption],
		buildDialogOptions(context.signal),
	);

	if (choice === allowOnceOption) {
		return {action: 'allow-once'};
	}

	if (choice === allowSessionOption) {
		return {action: 'allow-session', rule: params.sessionRule};
	}

	if (choice === undefined && context.signal?.aborted === true) {
		return {action: 'aborted'};
	}

	return {action: 'deny'};
}
