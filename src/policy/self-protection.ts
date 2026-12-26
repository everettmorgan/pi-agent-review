import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isRecord} from '../shared/guards.ts';
import {
	defaultResolveRealPath,
	isPathWithinPrefix,
	normalizeToolPath,
	type PathResolver,
} from './path-normalize.ts';
import {parseShellCommands, type ParsedShellCommand} from './shell-parse.ts';

export type SelfProtectionCall = {
	toolName: string;
	input: unknown;
	cwd: string;
};

export type SelfProtectionResult = {action: 'allow'} | {action: 'deny'; reason: string};

export type SelfProtectionOptions = {
	agentDir: string;
	extensionRoot?: string;
	resolveRealPath?: PathResolver;
};

const readTools = new Set(['read', 'ls', 'find', 'grep']);
const writeTools = new Set(['write', 'edit']);
const shellTools = new Set(['bash', 'powershell']);
const pathKeys = new Set(['path', 'file_path', 'filepath', 'filename', 'file', 'target', 'src', 'dest', 'paths']);
const mutatingShellBinaries = new Set([
	'rm',
	'rmdir',
	'mv',
	'cp',
	'chmod',
	'chown',
	'ln',
	'touch',
	'tee',
	'sed',
	'dd',
	'truncate',
	'install',
	'python',
	'python3',
	'node',
	'deno',
	'bun',
	'ruby',
	'perl',
	'git',
]);
const writeFlagPattern = /write|unlink|rm|rename|copy|chmod|open|set-content|add-content|out-file|remove-item|move-item/iv;
const maxScanDepth = 8;

type ProtectedSets = {
	noReadOrWrite: string[];
	noWrite: string[];
};

function detectInstalledExtensionRoot(): string | undefined {
	try {
		const here = path.dirname(fileURLToPath(import.meta.url));
		const root = path.resolve(here, '..', '..');
		const normalized = root.replaceAll('\\', '/').toLowerCase();
		if (normalized.includes('/extensions/') || normalized.includes('/node_modules/')) {
			return root;
		}

		return undefined;
	} catch {
		return undefined;
	}
}

function addWithReal(set: Set<string>, target: string, resolveRealPath: PathResolver): void {
	const abs = path.resolve(target);
	set.add(abs);
	const real = resolveRealPath(abs);
	if (real !== undefined) {
		set.add(real);
	}
}

function buildProtectedSets(callCwd: string, options: SelfProtectionOptions, resolveRealPath: PathResolver): ProtectedSets {
	const noReadOrWrite = new Set<string>();
	const noWrite = new Set<string>();
	const agentDir = path.resolve(options.agentDir);
	const cwd = path.resolve(callCwd);

	addWithReal(noReadOrWrite, path.join(agentDir, 'auth.json'), resolveRealPath);

	for (const entry of ['auto-guard', 'agent-review', 'settings.json', 'extensions', 'npm']) {
		addWithReal(noWrite, path.join(agentDir, entry), resolveRealPath);
	}

	for (const entry of ['auto-guard.json', 'agent-review.json', 'settings.json', 'extensions', 'npm']) {
		addWithReal(noWrite, path.join(cwd, '.pi', entry), resolveRealPath);
	}

	for (const entry of ['hooks', 'config']) {
		addWithReal(noWrite, path.join(cwd, '.git', entry), resolveRealPath);
	}

	addWithReal(noWrite, path.join(cwd, '.gitmodules'), resolveRealPath);

	const extensionRoot = options.extensionRoot ?? detectInstalledExtensionRoot();
	if (extensionRoot !== undefined) {
		addWithReal(noWrite, extensionRoot, resolveRealPath);
	}

	return {
		noReadOrWrite: [...noReadOrWrite],
		noWrite: [...noWrite],
	};
}

function matchesAnyPrefix(candidate: string, prefixes: readonly string[]): boolean {
	return prefixes.some(prefix => isPathWithinPrefix(candidate, prefix));
}

function isProtectedPath(
	rawPath: string,
	cwd: string,
	prefixes: readonly string[],
	resolveRealPath: PathResolver,
): boolean {
	const norm = normalizeToolPath(rawPath, cwd, resolveRealPath);
	if (matchesAnyPrefix(norm.lexical, prefixes)) {
		return true;
	}

	return norm.real !== undefined && matchesAnyPrefix(norm.real, prefixes);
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

function extractFilePaths(input: unknown): string[] {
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

function checkFileTool(call: SelfProtectionCall, sets: ProtectedSets, resolveRealPath: PathResolver): SelfProtectionResult {
	const paths = extractFilePaths(call.input);
	const isWrite = writeTools.has(call.toolName);
	const isRead = readTools.has(call.toolName);

	for (const target of paths) {
		if (isProtectedPath(target, call.cwd, sets.noReadOrWrite, resolveRealPath)) {
			return {action: 'deny', reason: 'Self-protection blocked access to Pi authentication credentials (auth.json).'};
		}

		if (isWrite && isProtectedPath(target, call.cwd, sets.noWrite, resolveRealPath)) {
			return {action: 'deny', reason: 'Self-protection blocked modifying safety configuration, extension code, or executable repo hooks.'};
		}

		if (isRead && isScopeToolCovering(target, call.cwd, sets.noReadOrWrite, resolveRealPath)) {
			return {action: 'deny', reason: 'Self-protection blocked broad search covering Pi authentication credentials (auth.json).'};
		}
	}

	return {action: 'allow'};
}

function isScopeToolCovering(
	rawPath: string,
	cwd: string,
	prefixes: readonly string[],
	resolveRealPath: PathResolver,
): boolean {
	const norm = normalizeToolPath(rawPath, cwd, resolveRealPath);
	return prefixes.some(prefix => isPathWithinPrefix(prefix, norm.lexical) || (norm.real !== undefined && isPathWithinPrefix(prefix, norm.real)));
}

function checkSingleShellCommand(
	cmd: ParsedShellCommand,
	call: SelfProtectionCall,
	sets: ProtectedSets,
	resolveRealPath: PathResolver,
	raw: string,
): SelfProtectionResult | undefined {
	const tokens = [...cmd.args, ...cmd.redirects];
	if (tokens.some(token => isProtectedPath(token, call.cwd, sets.noReadOrWrite, resolveRealPath))) {
		return {action: 'deny', reason: 'Self-protection blocked shell access to Pi authentication credentials (auth.json).'};
	}

	const isRedirectHit = cmd.redirects.some(target => isProtectedPath(target, call.cwd, sets.noWrite, resolveRealPath));
	const isMutating = mutatingShellBinaries.has(cmd.binary) || (call.toolName === 'powershell' && writeFlagPattern.test(raw));
	if (isRedirectHit || (isMutating && cmd.args.some(arg => isProtectedPath(arg, call.cwd, sets.noWrite, resolveRealPath)))) {
		return {action: 'deny', reason: 'Self-protection blocked shell modification of safety configuration, extension code, or executable repo hooks.'};
	}

	return undefined;
}

function checkShellCommand(call: SelfProtectionCall, sets: ProtectedSets, resolveRealPath: PathResolver): SelfProtectionResult {
	const raw = isRecord(call.input) && typeof call.input.command === 'string' ? call.input.command : '';
	if (raw.trim() === '') {
		return {action: 'allow'};
	}

	for (const cmd of parseShellCommands(raw)) {
		const denied = checkSingleShellCommand(cmd, call, sets, resolveRealPath, raw);
		if (denied !== undefined) {
			return denied;
		}
	}

	return {action: 'allow'};
}

function collectNestedValues(value: unknown, depth: number, seen: Set<unknown>, out: string[]): void {
	if (Array.isArray(value)) {
		for (const item of value) {
			collectStrings(item, depth + 1, seen, out);
		}

		return;
	}

	if (isRecord(value)) {
		for (const entry of Object.values(value)) {
			collectStrings(entry, depth + 1, seen, out);
		}
	}
}

function collectStrings(value: unknown, depth: number, seen: Set<unknown>, out: string[]): void {
	if (typeof value === 'string') {
		if (value.trim() !== '') {
			out.push(value);
		}

		return;
	}

	if (depth > maxScanDepth || value === null || typeof value !== 'object' || seen.has(value)) {
		return;
	}

	seen.add(value);
	collectNestedValues(value, depth, seen, out);
}

function checkGenericTool(call: SelfProtectionCall, sets: ProtectedSets, resolveRealPath: PathResolver): SelfProtectionResult {
	const strings: string[] = [];
	collectStrings(call.input, 0, new Set<unknown>(), strings);
	for (const value of strings) {
		if (isProtectedPath(value, call.cwd, sets.noReadOrWrite, resolveRealPath)) {
			return {action: 'deny', reason: 'Self-protection blocked access to Pi authentication credentials (auth.json).'};
		}

		if (isProtectedPath(value, call.cwd, sets.noWrite, resolveRealPath)) {
			return {action: 'deny', reason: 'Self-protection blocked referencing protected safety configuration or extension paths.'};
		}
	}

	return {action: 'allow'};
}

export function checkSelfProtection(call: SelfProtectionCall, options: SelfProtectionOptions): SelfProtectionResult {
	const resolveRealPath = options.resolveRealPath ?? defaultResolveRealPath;
	const sets = buildProtectedSets(call.cwd, options, resolveRealPath);

	if (readTools.has(call.toolName) || writeTools.has(call.toolName)) {
		return checkFileTool(call, sets, resolveRealPath);
	}

	if (shellTools.has(call.toolName)) {
		return checkShellCommand(call, sets, resolveRealPath);
	}

	return checkGenericTool(call, sets, resolveRealPath);
}
