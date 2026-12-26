import {readFileSync, realpathSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

export type PathResolver = (targetPath: string) => string | undefined;

export type NormalizedPath = {
	lexical: string;
	real: string | undefined;
};

const unicodeSpacePattern = /[\u{00A0}\u{1680}\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}]/gv;
const homeEnvPattern = /^\$(?:HOME|\{HOME\})(?=$|[\/\\])/v;
const tildePattern = /^~(?=$|[\/\\])/v;
const isCaseInsensitivePlatform = process.platform === 'darwin' || process.platform === 'win32';

export function defaultResolveRealPath(targetPath: string): string | undefined {
	try {
		return realpathSync(targetPath);
	} catch {
		return undefined;
	}
}

export function stripSurroundingQuotes(raw: string): string {
	if (raw.length < 2) {
		return raw;
	}

	const first = raw.at(0);
	const last = raw.at(-1);
	if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
		return raw.slice(1, -1);
	}

	return raw;
}

export function stripToolPathDecorators(rawPath: string): string {
	const cleaned = stripSurroundingQuotes(rawPath.replaceAll(unicodeSpacePattern, ' ').trim()).trim();
	const withoutMention = cleaned.replace(/^@+/v, '');
	if (withoutMention.startsWith('file://')) {
		try {
			return fileURLToPath(withoutMention);
		} catch {
			return withoutMention;
		}
	}

	return withoutMention;
}

export function expandHome(rawPath: string, homeDir: string = homedir()): string {
	if (tildePattern.test(rawPath)) {
		return homeDir + rawPath.slice(1);
	}

	if (homeEnvPattern.test(rawPath)) {
		const match = homeEnvPattern.exec(rawPath);
		const prefixLength = match?.[0].length ?? 0;
		return homeDir + rawPath.slice(prefixLength);
	}

	return rawPath;
}

export function resolveExistingRealPath(targetPath: string, resolveRealPath: PathResolver): string | undefined {
	const remainder: string[] = [];
	let current = targetPath;

	for (;;) {
		const resolved = resolveRealPath(current);
		if (resolved !== undefined) {
			return remainder.length === 0 ? resolved : path.join(resolved, ...remainder.toReversed());
		}

		const parent = path.dirname(current);
		if (parent === current) {
			return undefined;
		}

		remainder.push(path.basename(current));
		current = parent;
	}
}

export function comparePathCase(value: string): string {
	return isCaseInsensitivePlatform ? value.toLowerCase() : value;
}

export function normalizeToolPath(
	rawPath: string,
	cwd: string,
	resolveRealPath: PathResolver = defaultResolveRealPath,
	homeDir: string = homedir(),
): NormalizedPath {
	const undecorated = stripToolPathDecorators(rawPath);
	const expanded = expandHome(undecorated, homeDir);
	const lexical = path.resolve(cwd, expanded);
	const real = resolveExistingRealPath(lexical, resolveRealPath);
	return {lexical, real};
}

function isRelativeInside(relativePath: string): boolean {
	return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

export function isPathWithinPrefix(candidatePath: string, directoryPath: string): boolean {
	const relative = path.relative(comparePathCase(directoryPath), comparePathCase(candidatePath));
	return isRelativeInside(relative);
}

export function isPathWithinDirectory(
	targetPath: string,
	directory: string,
	resolveRealPath: PathResolver = defaultResolveRealPath,
	homeDir: string = homedir(),
): boolean {
	const dirNorm = normalizeToolPath(directory, directory, resolveRealPath, homeDir);
	const targetNorm = normalizeToolPath(targetPath, directory, resolveRealPath, homeDir);

	if (!isPathWithinPrefix(targetNorm.lexical, dirNorm.lexical)) {
		return false;
	}

	if (targetNorm.real === undefined) {
		return false;
	}

	return isPathWithinPrefix(targetNorm.real, dirNorm.real ?? dirNorm.lexical);
}

export function resolveSystemTempDirs(resolveRealPath: PathResolver = defaultResolveRealPath): string[] {
	const rawTemp = tmpdir();
	const lexical = path.resolve(rawTemp);
	const real = resolveRealPath(lexical);
	const roots = new Set<string>([lexical]);
	if (real !== undefined) {
		roots.add(real);
	}

	if (lexical.startsWith('/var/folders/')) {
		roots.add(`/private${lexical}`);
	}

	return [...roots];
}

export function resolveGitCommonDir(cwd: string, resolveRealPath: PathResolver = defaultResolveRealPath): string | undefined {
	const dotGit = path.join(path.resolve(cwd), '.git');
	try {
		const raw = readFileSync(dotGit, 'utf8').trim();
		if (!raw.startsWith('gitdir:')) {
			return undefined;
		}

		const gitDir = path.resolve(cwd, raw.slice('gitdir:'.length).trim());
		const commonFile = path.join(gitDir, 'commondir');
		try {
			const relCommon = readFileSync(commonFile, 'utf8').trim();
			const common = path.resolve(gitDir, relCommon);
			return resolveRealPath(common) ?? common;
		} catch {
			return resolveRealPath(gitDir) ?? gitDir;
		}
	} catch {
		return undefined;
	}
}
