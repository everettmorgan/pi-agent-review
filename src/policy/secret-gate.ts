import path from 'node:path';
import {isRecord} from '../shared/guards.ts';
import {
	defaultResolveRealPath,
	normalizeToolPath,
	stripToolPathDecorators,
	type PathResolver,
} from './path-normalize.ts';
import {extractShellPathTokens} from './shell-parse.ts';

export {defaultResolveRealPath, type PathResolver} from './path-normalize.ts';

export type GateResult = {action: 'allow'} | {action: 'deny'; reason: string};

export type GateCall = {
	toolName: string;
	input: unknown;
	cwd: string;
};

type Candidate = {
	kind: 'path' | 'command';
	value: string;
};

const maxDepth = 8;

const structuredPathKeys = new Set([
	'path',
	'file_path',
	'filepath',
	'filename',
	'file',
	'target',
	'src',
	'dest',
	'paths',
	'glob',
]);

const commandKeys = new Set(['command', 'cmd', 'script']);

const contentKeys = new Set([
	'content',
	'text',
	'body',
	'oldtext',
	'newtext',
	'patch',
	'diff',
	'prompt',
	'message',
	'reason',
	'description',
]);

const secretTemplatePatterns: readonly RegExp[] = [
	/(?:^|\/)\.env\.(?:example|sample|template|dist|schema|defaults)$/v,
	/\.pub$/v,
];

const knownHostsPattern = /(?:^|\/)known_hosts$/v;
const sshDirectoryPattern = /(?:^|\/)\.ssh\//v;

const unconditionalSecretPatterns: readonly RegExp[] = [
	/(?:^|\/)\.npmrc$/v,
	/(?:^|\/)\.netrc$/v,
	/(?:^|\/)\.pypirc$/v,
	/\.(?:pem|p12|pfx|jks|keystore)$/v,
	/(?:^|\/)credentials(?:\.json)?$/v,
	/(?:^|\/)\.aws\//v,
	/(?:^|\/)\.gnupg\//v,
	/(?:^|\/)\.kube\/config$/v,
	/(?:^|\/)\.docker\/config\.json$/v,
	/^\/proc\/(?:self|\d+)\/environ$/v,
];

const templatableSecretPatterns: readonly RegExp[] = [
	/(?:^|\/)\.env(?:\.[^\/]*)?$/v,
	/(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.ppk)?$/v,
];

const globPattern = /[*?\[]/v;
// eslint-disable-next-line no-useless-escape, regexp/no-useless-escape
const shellSplitPattern = /[\s"\&'\(\),;<>`\|]+/v;

function collectFromArray(
	items: unknown[],
	inheritedKind: 'path' | 'command' | undefined,
	depth: number,
	seen: Set<unknown>,
	out: Candidate[],
): void {
	for (const item of items) {
		collectFromValue(item, inheritedKind, depth + 1, seen, out);
	}
}

function collectFromRecord(
	record: Record<string, unknown>,
	inheritedKind: 'path' | 'command' | undefined,
	depth: number,
	seen: Set<unknown>,
	out: Candidate[],
): void {
	for (const [key, entryValue] of Object.entries(record)) {
		const lowerKey = key.toLowerCase();
		if (contentKeys.has(lowerKey)) {
			continue;
		}

		const nextKind = classifyKey(lowerKey) ?? inheritedKind;
		collectFromValue(entryValue, nextKind, depth + 1, seen, out);
	}
}

function collectFromValue(
	value: unknown,
	inheritedKind: 'path' | 'command' | undefined,
	depth: number,
	seen: Set<unknown>,
	out: Candidate[],
): void {
	if (typeof value === 'string') {
		if (inheritedKind !== undefined && value.trim() !== '') {
			out.push({kind: inheritedKind, value});
		}

		return;
	}

	if (depth > maxDepth || value === null || typeof value !== 'object' || seen.has(value)) {
		return;
	}

	seen.add(value);
	if (Array.isArray(value)) {
		collectFromArray(value, inheritedKind, depth, seen, out);
		return;
	}

	if (isRecord(value)) {
		collectFromRecord(value, inheritedKind, depth, seen, out);
	}
}

function classifyKey(lowerKey: string): 'path' | 'command' | undefined {
	if (structuredPathKeys.has(lowerKey)) {
		return 'path';
	}

	if (commandKeys.has(lowerKey)) {
		return 'command';
	}

	return undefined;
}

function normalizeToken(raw: string): string {
	const cleaned = stripToolPathDecorators(raw)
		.replaceAll('\\', '/')
		.toLowerCase()
		.replace(/^(?:\$home|\$\{home\}|~)(?=$|\/)/v, '');
	if (cleaned === '') {
		return '';
	}

	return path.posix.normalize(cleaned);
}

function isSecretTemplate(token: string): boolean {
	return secretTemplatePatterns.some(pattern => pattern.test(token));
}

function matchesSecretToken(raw: string): boolean {
	const token = normalizeToken(raw);
	if (token === '') {
		return false;
	}

	if (unconditionalSecretPatterns.some(pattern => pattern.test(token))) {
		return true;
	}

	if (isSecretTemplate(token)) {
		return false;
	}

	if (templatableSecretPatterns.some(pattern => pattern.test(token))) {
		return true;
	}

	return sshDirectoryPattern.test(token) && !knownHostsPattern.test(token);
}

function expandTokenVariants(token: string): string[] {
	const equalsIndex = token.indexOf('=');
	if (equalsIndex === -1) {
		return [token];
	}

	return [token, token.slice(equalsIndex + 1)];
}

function tokenizeAndCheck(value: string): boolean {
	const parts = value.split(shellSplitPattern);
	for (const part of parts) {
		if (part === '') {
			continue;
		}

		if (expandTokenVariants(part).some(variant => matchesSecretToken(variant))) {
			return true;
		}
	}

	return false;
}

export function isSecretPath(candidate: string, cwd: string, resolveRealPath: PathResolver = defaultResolveRealPath): boolean {
	if (matchesSecretToken(candidate) || tokenizeAndCheck(candidate)) {
		return true;
	}

	if (globPattern.test(candidate)) {
		return false;
	}

	const norm = normalizeToolPath(candidate, cwd, resolveRealPath);
	if (matchesSecretToken(norm.lexical)) {
		return true;
	}

	return norm.real !== undefined && matchesSecretToken(norm.real);
}

function checkCommandValue(value: string, cwd: string, resolveRealPath: PathResolver): boolean {
	if (tokenizeAndCheck(value)) {
		return true;
	}

	for (const token of extractShellPathTokens(value)) {
		if (expandTokenVariants(token).some(variant => matchesSecretToken(variant))) {
			return true;
		}

		if (!globPattern.test(token) && (token.includes('/') || token.includes('~') || token.startsWith('$HOME'))) {
			const norm = normalizeToolPath(token, cwd, resolveRealPath);
			if (norm.real !== undefined && matchesSecretToken(norm.real)) {
				return true;
			}
		}
	}

	return false;
}

function checkCandidate(candidate: Candidate, cwd: string, resolveRealPath: PathResolver): boolean {
	if (candidate.kind === 'path') {
		return isSecretPath(candidate.value, cwd, resolveRealPath);
	}

	return checkCommandValue(candidate.value, cwd, resolveRealPath);
}

export function checkSecretGate(call: GateCall, resolveRealPath: PathResolver = defaultResolveRealPath): GateResult {
	const candidates: Candidate[] = [];
	collectFromValue(call.input, undefined, 0, new Set<unknown>(), candidates);

	for (const candidate of candidates) {
		if (checkCandidate(candidate, call.cwd, resolveRealPath)) {
			return {
				action: 'deny',
				reason: `Access to a secret or credential path is not permitted: ${candidate.value.trim().slice(0, 200)}`,
			};
		}
	}

	return {action: 'allow'};
}
