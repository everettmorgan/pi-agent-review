import {
	mkdir,
	mkdtemp,
	rm,
	writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
	afterEach,
	describe,
	expect,
	it,
} from 'vitest';
import {isPathWithinDirectory, isSafeLocalRead} from '../src/policy/safe-read.ts';

const identity = (target: string) => target;

describe('isPathWithinDirectory', () => {
	it('accepts paths inside directory and rejects traversal or outside paths', () => {
		expect(isPathWithinDirectory('src/index.ts', '/repo', identity)).toBe(true);
		expect(isPathWithinDirectory('/repo/docs/arch.md', '/repo', identity)).toBe(true);
		expect(isPathWithinDirectory('.', '/repo', identity)).toBe(true);
		expect(isPathWithinDirectory('@src/index.ts', '/repo', identity)).toBe(true);
		expect(isPathWithinDirectory('file:///repo/docs/arch.md', '/repo', identity)).toBe(true);
		expect(isPathWithinDirectory('../other/file.ts', '/repo', identity)).toBe(false);
		expect(isPathWithinDirectory('/etc/passwd', '/repo', identity)).toBe(false);
		expect(isPathWithinDirectory('/repo-evil/file.ts', '/repo', identity)).toBe(false);
	});

	it('rejects symlinks resolving outside the directory', () => {
		const resolver = (target: string) => (target === '/repo/link.txt' ? '/etc/passwd' : target);
		expect(isPathWithinDirectory('link.txt', '/repo', resolver)).toBe(false);
	});

	it('walks up ancestors for non-existent paths', () => {
		const resolver = (target: string) => {
			if (target === '/repo/new-dir/file.ts' || target === '/repo/new-dir') {
				return undefined;
			}

			return target;
		};

		expect(isPathWithinDirectory('new-dir/file.ts', '/repo', resolver)).toBe(true);
	});
});

describe('isSafeLocalRead', () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir !== undefined) {
				// eslint-disable-next-line no-await-in-loop
				await rm(dir, {recursive: true, force: true});
			}
		}
	});

	it('fast-allows workspace-local read/ls/find/grep calls including @ and file:// decorators', () => {
		expect(isSafeLocalRead({toolName: 'read', input: {path: 'README.md'}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'read', input: {path: '@README.md'}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'read', input: {path: 'file:///repo/README.md'}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'ls', input: {}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'find', input: {path: 'src'}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'grep', input: {paths: ['src', 'test']}, cwd: '/repo'}, identity)).toBe(true);
	});

	it('supports allowExternalReadDirs and allowTempDir', () => {
		const outsideCall = {toolName: 'read', input: {path: '/shared/docs/spec.md'}, cwd: '/repo'};
		expect(isSafeLocalRead(outsideCall, {resolveRealPath: identity})).toBe(false);
		expect(isSafeLocalRead(outsideCall, {resolveRealPath: identity, allowExternalReadDirs: ['/shared/docs']})).toBe(true);

		const tempFile = path.join(tmpdir(), 'safe-read-note.txt');
		const tempCall = {toolName: 'read', input: {path: tempFile}, cwd: '/repo'};
		expect(isSafeLocalRead(tempCall, {resolveRealPath: identity, allowTempDir: false})).toBe(false);
		expect(isSafeLocalRead(tempCall, {resolveRealPath: identity, allowTempDir: true})).toBe(true);
	});

	it('rejects omitted-path or scoped ls/find/grep when subtree contains a secret file', async () => {
		const repo = await mkdtemp(path.join(tmpdir(), 'pi-safe-read-'));
		tempDirs.push(repo);
		await mkdir(path.join(repo, 'apps', 'web'), {recursive: true});
		await writeFile(path.join(repo, 'apps', 'web', '.env'), 'SECRET=1\n');

		expect(isSafeLocalRead({toolName: 'ls', input: {}, cwd: repo})).toBe(false);
		expect(isSafeLocalRead({toolName: 'find', input: {path: 'apps'}, cwd: repo})).toBe(false);
		expect(isSafeLocalRead({toolName: 'grep', input: {pattern: 'SECRET'}, cwd: repo})).toBe(false);

		await mkdir(path.join(repo, 'src'), {recursive: true});
		await writeFile(path.join(repo, 'src', 'index.ts'), 'export const ok = true;\n');
		expect(isSafeLocalRead({toolName: 'grep', input: {path: 'src', pattern: 'ok'}, cwd: repo})).toBe(true);
	});

	it('does not fast-allow read without an explicit path, non-read tools, or out-of-workspace reads', () => {
		expect(isSafeLocalRead({toolName: 'read', input: {}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'write', input: {path: 'README.md', content: 'hi'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'edit', input: {path: 'README.md'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'bash', input: {command: 'ls'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'mcp_read', input: {path: 'README.md'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'read', input: {path: '../secret.txt'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'grep', input: {paths: ['src', '/outside']}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'read', input: {path: 123}, cwd: '/repo'}, identity)).toBe(false);
	});
});
