import {isRecord} from '../shared/guards.ts';
import {
	defaultResolveRealPath,
	isPathWithinPrefix,
	normalizeToolPath,
	type PathResolver,
} from './path-normalize.ts';
import {extractShellPathTokens} from './shell-parse.ts';

export type RuleCall = {
	toolName: string;
	input: unknown;
	cwd: string;
};

export type CompiledRules = {
	allow: RegExp[];
	deny: RegExp[];
};

const coveredBuiltinTools = new Set(['bash', 'powershell', 'read', 'write', 'edit', 'grep', 'find', 'ls']);
const scopeTools = new Set(['grep', 'find', 'ls']);
const shellTools = new Set(['bash', 'powershell']);
const pathKeys = new Set(['path', 'file_path', 'filepath', 'filename', 'file', 'paths']);

export function normalizeToolName(name: string): string {
	return name.replaceAll(/\W/gv, '_');
}

export function compileRulePattern(raw: string): {ok: true; value: RegExp} | {ok: false; error: string} {
	const trimmed = raw.trim();
	if (trimmed === '') {
		return {ok: false, error: 'Rule pattern must be a non-empty string.'};
	}

	try {
		if (trimmed.startsWith('/')) {
			const lastSlash = trimmed.lastIndexOf('/');
			if (lastSlash > 0) {
				const source = trimmed.slice(1, lastSlash);
				const flags = trimmed.slice(lastSlash + 1);
				return {ok: true, value: new RegExp(source, flags)};
			}
		}

		// Allow standard JS regex syntax (e.g. [;&|], [a-z-]) in user-authored JSON rules;
		// callers wanting /v or other flags can write "/pattern/flags".
		// eslint-disable-next-line require-unicode-regexp
		return {ok: true, value: new RegExp(trimmed)};
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		return {ok: false, error: `Invalid regex rule "${trimmed}": ${message}`};
	}
}

export function compileRules(allow: readonly string[], deny: readonly string[]): {ok: true; value: CompiledRules} | {ok: false; error: string} {
	const compiledAllow: RegExp[] = [];
	for (const pattern of allow) {
		const result = compileRulePattern(pattern);
		if (!result.ok) {
			return result;
		}

		compiledAllow.push(result.value);
	}

	const compiledDeny: RegExp[] = [];
	for (const pattern of deny) {
		const result = compileRulePattern(pattern);
		if (!result.ok) {
			return result;
		}

		compiledDeny.push(result.value);
	}

	return {ok: true, value: {allow: compiledAllow, deny: compiledDeny}};
}

function summarizeCallForRegex(call: RuleCall): string[] {
	const targets: string[] = [];
	if (isRecord(call.input)) {
		if (typeof call.input.command === 'string') {
			targets.push(call.input.command, `${call.toolName}:${call.input.command}`);
		}

		if (typeof call.input.path === 'string') {
			targets.push(call.input.path, `${call.toolName}:${call.input.path}`);
			const norm = normalizeToolPath(call.input.path, call.cwd);
			targets.push(norm.lexical, `${call.toolName}:${norm.lexical}`);
			if (norm.real !== undefined) {
				targets.push(norm.real, `${call.toolName}:${norm.real}`);
			}
		}
	}

	targets.push(call.toolName);
	return targets;
}

export function matchesCompiledRules(call: RuleCall, rules: readonly RegExp[]): RegExp | undefined {
	if (rules.length === 0) {
		return undefined;
	}

	const targets = summarizeCallForRegex(call);
	return rules.find(rule => targets.some(target => rule.test(target)));
}

export function isIgnoredTool(toolName: string, ignoreTools: readonly string[]): boolean {
	if (coveredBuiltinTools.has(toolName)) {
		return false;
	}

	const normalized = normalizeToolName(toolName);
	return ignoreTools.some(entry => normalizeToolName(entry) === normalized);
}

function pushStringOrArray(value: unknown, out: string[]): void {
	if (typeof value === 'string' && value.trim() !== '') {
		out.push(value);
		return;
	}

	if (!Array.isArray(value)) {
		return;
	}

	for (const item of value) {
		if (typeof item === 'string' && item.trim() !== '') {
			out.push(item);
		}
	}
}

function extractPaths(input: unknown): string[] {
	if (!isRecord(input)) {
		return [];
	}

	const result: string[] = [];
	for (const [key, value] of Object.entries(input)) {
		if (pathKeys.has(key.toLowerCase())) {
			pushStringOrArray(value, result);
		}
	}

	return result;
}

function normalizeDeclaredPaths(denyPaths: readonly string[], cwd: string, resolveRealPath: PathResolver): string[] {
	const out = new Set<string>();
	for (const entry of denyPaths) {
		const norm = normalizeToolPath(entry, cwd, resolveRealPath);
		out.add(norm.lexical);
		if (norm.real !== undefined) {
			out.add(norm.real);
		}
	}

	return [...out];
}

function pathTouchesDeclared(candidate: string, cwd: string, declared: readonly string[], resolveRealPath: PathResolver): boolean {
	const norm = normalizeToolPath(candidate, cwd, resolveRealPath);
	return declared.some(prefix => isPathWithinPrefix(norm.lexical, prefix) || (norm.real !== undefined && isPathWithinPrefix(norm.real, prefix)));
}

function scopeCoversDeclared(target: string, cwd: string, declared: readonly string[], resolveRealPath: PathResolver): boolean {
	const norm = normalizeToolPath(target, cwd, resolveRealPath);
	return declared.some(prefix => isPathWithinPrefix(prefix, norm.lexical) || (norm.real !== undefined && isPathWithinPrefix(prefix, norm.real)));
}

function checkFileDenyPaths(
	call: RuleCall,
	declared: readonly string[],
	resolveRealPath: PathResolver,
): {matched: boolean; reason?: string} {
	const paths = extractPaths(call.input);
	const isScope = scopeTools.has(call.toolName);
	const targets = paths.length > 0 ? paths : (isScope ? [call.cwd] : []);
	for (const target of targets) {
		if (pathTouchesDeclared(target, call.cwd, declared, resolveRealPath)) {
			return {matched: true, reason: 'Tool call touches a user-protected path.'};
		}

		if (isScope && scopeCoversDeclared(target, call.cwd, declared, resolveRealPath)) {
			return {matched: true, reason: 'Search scope covers a user-protected path.'};
		}
	}

	return {matched: false};
}

export function checkDenyPaths(
	call: RuleCall,
	denyPaths: readonly string[],
	resolveRealPath: PathResolver = defaultResolveRealPath,
): {matched: boolean; reason?: string} {
	if (denyPaths.length === 0) {
		return {matched: false};
	}

	const declared = normalizeDeclaredPaths(denyPaths, call.cwd, resolveRealPath);
	if (!shellTools.has(call.toolName)) {
		return checkFileDenyPaths(call, declared, resolveRealPath);
	}

	const raw = isRecord(call.input) && typeof call.input.command === 'string' ? call.input.command : '';
	const hasHit = extractShellPathTokens(raw).some(token => pathTouchesDeclared(token, call.cwd, declared, resolveRealPath));
	return hasHit ? {matched: true, reason: 'Tool call touches a user-protected path.'} : {matched: false};
}
