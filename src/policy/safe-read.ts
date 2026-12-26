import {readdirSync, type Dirent} from 'node:fs';
import path from 'node:path';
import {isRecord} from '../shared/guards.ts';
import {
	defaultResolveRealPath,
	isPathWithinDirectory,
	normalizeToolPath,
	resolveSystemTempDirs,
	type PathResolver,
} from './path-normalize.ts';
import {isSecretPath} from './secret-gate.ts';

export {isPathWithinDirectory} from './path-normalize.ts';

const safeReadTools = new Set(['read', 'ls', 'find', 'grep']);
const scopeTools = new Set(['ls', 'find', 'grep']);
const singlePathKeys = ['path', 'file_path', 'filePath', 'filename'] as const;
const maxSubtreeDepth = 5;
const maxSubtreeEntries = 300;
const skippedDirs = new Set(['node_modules', '.git']);

export type ReadToolCall = {
	toolName: string;
	input: unknown;
	cwd: string;
};

export type SafeReadOptions = {
	resolveRealPath?: PathResolver;
	allowExternalReadDirs?: readonly string[];
	allowTempDir?: boolean;
};

export function extractStructuredPaths(input: unknown): {ok: true; paths: string[]} | {ok: false} {
	if (!isRecord(input)) {
		return {ok: false};
	}

	const paths: string[] = [];
	for (const key of singlePathKeys) {
		const value = input[key];
		if (value === undefined) {
			continue;
		}

		if (typeof value !== 'string') {
			return {ok: false};
		}

		paths.push(value);
	}

	if (input.paths !== undefined) {
		if (!Array.isArray(input.paths) || input.paths.some(item => typeof item !== 'string')) {
			return {ok: false};
		}

		paths.push(...(input.paths as string[]));
	}

	return {ok: true, paths};
}

function isAllowedDirectory(targetPath: string, callCwd: string, allowedDirs: readonly string[], resolveRealPath: PathResolver): boolean {
	if (isPathWithinDirectory(targetPath, callCwd, resolveRealPath)) {
		return true;
	}

	const normTarget = normalizeToolPath(targetPath, callCwd, resolveRealPath);
	return allowedDirs.some(dir => {
		const normDir = normalizeToolPath(dir, callCwd, resolveRealPath);
		return isPathWithinDirectory(normTarget.lexical, normDir.lexical, resolveRealPath);
	});
}

function shouldRecurse(entry: Dirent, depth: number): boolean {
	return entry.isDirectory() && !entry.isSymbolicLink() && !skippedDirs.has(entry.name) && depth < maxSubtreeDepth;
}

function readDirectoryEntries(dir: string): Dirent[] | undefined {
	try {
		return readdirSync(dir, {withFileTypes: true});
	} catch {
		return undefined;
	}
}

function isSubtreeFreeOfSecrets(rootDir: string, callCwd: string, resolveRealPath: PathResolver): boolean {
	const queue: Array<{dir: string; depth: number}> = [{dir: rootDir, depth: 0}];
	let visited = 0;

	while (queue.length > 0) {
		const current = queue.shift();
		const entries = current === undefined ? undefined : readDirectoryEntries(current.dir);
		if (current === undefined || entries === undefined) {
			continue;
		}

		for (const entry of entries) {
			visited += 1;
			if (visited > maxSubtreeEntries) {
				return false;
			}

			const fullPath = path.join(current.dir, entry.name);
			if (isSecretPath(fullPath, callCwd, resolveRealPath)) {
				return false;
			}

			if (shouldRecurse(entry, current.depth)) {
				queue.push({dir: fullPath, depth: current.depth + 1});
			}
		}
	}

	return true;
}

function normalizeSafeReadOptions(optionsOrResolver: SafeReadOptions | PathResolver | undefined): SafeReadOptions {
	if (typeof optionsOrResolver === 'function') {
		return {resolveRealPath: optionsOrResolver};
	}

	return optionsOrResolver ?? {};
}

function resolveTargets(toolName: string, paths: string[], cwd: string): string[] {
	if (paths.length > 0) {
		return paths;
	}

	return toolName === 'read' ? [] : [cwd];
}

export function isSafeLocalRead(call: ReadToolCall, optionsOrResolver?: SafeReadOptions | PathResolver): boolean {
	if (!safeReadTools.has(call.toolName)) {
		return false;
	}

	const options = normalizeSafeReadOptions(optionsOrResolver);
	const resolveRealPath = options.resolveRealPath ?? defaultResolveRealPath;
	const extracted = extractStructuredPaths(call.input);
	if (!extracted.ok) {
		return false;
	}

	const targets = resolveTargets(call.toolName, extracted.paths, call.cwd);
	if (targets.length === 0) {
		return false;
	}

	const allowedDirs = [
		...(options.allowExternalReadDirs ?? []),
		...(options.allowTempDir === true ? resolveSystemTempDirs(resolveRealPath) : []),
	];
	if (targets.some(targetPath => !isAllowedDirectory(targetPath, call.cwd, allowedDirs, resolveRealPath))) {
		return false;
	}

	if (!scopeTools.has(call.toolName)) {
		return true;
	}

	return targets.every(targetPath => {
		const norm = normalizeToolPath(targetPath, call.cwd, resolveRealPath);
		return isSubtreeFreeOfSecrets(norm.real ?? norm.lexical, call.cwd, resolveRealPath);
	});
}
