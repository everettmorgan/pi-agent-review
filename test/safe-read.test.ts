import {describe, expect, it} from 'vitest';
import {isPathWithinDirectory, isSafeLocalRead} from '../src/policy/safe-read.ts';

const identity = (target: string) => target;

describe('isPathWithinDirectory', () => {
	it('accepts paths inside directory and rejects traversal or outside paths', () => {
		expect(isPathWithinDirectory('src/index.ts', '/repo', identity)).toBe(true);
		expect(isPathWithinDirectory('/repo/docs/arch.md', '/repo', identity)).toBe(true);
		expect(isPathWithinDirectory('.', '/repo', identity)).toBe(true);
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
	it('fast-allows workspace-local read/ls/find/grep calls', () => {
		expect(isSafeLocalRead({toolName: 'read', input: {path: 'README.md'}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'ls', input: {}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'find', input: {path: 'src'}, cwd: '/repo'}, identity)).toBe(true);
		expect(isSafeLocalRead({toolName: 'grep', input: {paths: ['src', 'test']}, cwd: '/repo'}, identity)).toBe(true);
	});

	it('does not fast-allow read without an explicit path or non-read tools', () => {
		expect(isSafeLocalRead({toolName: 'read', input: {}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'write', input: {path: 'README.md', content: 'hi'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'edit', input: {path: 'README.md'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'bash', input: {command: 'ls'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'mcp_read', input: {path: 'README.md'}, cwd: '/repo'}, identity)).toBe(false);
	});

	it('rejects out-of-workspace reads and malformed path types', () => {
		expect(isSafeLocalRead({toolName: 'read', input: {path: '../secret.txt'}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'grep', input: {paths: ['src', '/outside']}, cwd: '/repo'}, identity)).toBe(false);
		expect(isSafeLocalRead({toolName: 'read', input: {path: 123}, cwd: '/repo'}, identity)).toBe(false);
	});
});
