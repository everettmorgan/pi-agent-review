import path from 'node:path';
import {isRecord} from '../shared/guards.ts';
import {defaultResolveRealPath, type PathResolver} from './secret-gate.ts';

const safeReadTools = new Set(['read', 'ls', 'find', 'grep']);
const singlePathKeys = ['path', 'file_path', 'filePath', 'filename'] as const;

export type ReadToolCall = {
	toolName: string;
	input: unknown;
	cwd: string;
};

function isRelativeInside(relativePath: string): boolean {
	return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

function resolveExistingPath(targetPath: string, resolveRealPath: PathResolver): string | undefined {
	let current = targetPath;
	for (;;) {
		const resolved = resolveRealPath(current);
		if (resolved !== undefined) {
			return resolved;
		}

		const parent = path.dirname(current);
		if (parent === current) {
			return undefined;
		}

		current = parent;
	}
}

export function isPathWithinDirectory(
	targetPath: string,
	directory: string,
	resolveRealPath: PathResolver = defaultResolveRealPath,
): boolean {
	const absDir = path.resolve(directory);
	const absTarget = path.resolve(absDir, targetPath);

	if (!isRelativeInside(path.relative(absDir, absTarget))) {
		return false;
	}

	const realDir = resolveRealPath(absDir) ?? absDir;
	const realTarget = resolveExistingPath(absTarget, resolveRealPath);
	if (realTarget === undefined) {
		return false;
	}

	return isRelativeInside(path.relative(realDir, realTarget));
}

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

export function isSafeLocalRead(call: ReadToolCall, resolveRealPath: PathResolver = defaultResolveRealPath): boolean {
	if (!safeReadTools.has(call.toolName)) {
		return false;
	}

	const extracted = extractStructuredPaths(call.input);
	if (!extracted.ok) {
		return false;
	}

	if (extracted.paths.length === 0) {
		return call.toolName !== 'read';
	}

	return extracted.paths.every(targetPath => isPathWithinDirectory(targetPath, call.cwd, resolveRealPath));
}
