import {
	mkdtemp,
	rm,
	symlink,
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
import {
	expandHome,
	isPathWithinDirectory,
	isPathWithinPrefix,
	normalizeToolPath,
	resolveExistingRealPath,
	resolveGitCommonDir,
	resolveSystemTempDirs,
	stripSurroundingQuotes,
	stripToolPathDecorators,
} from '../src/policy/path-normalize.ts';

describe('path-normalize', () => {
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

	it('strips quotes, @ mentions, file:// URLs, and expands ~/$HOME', () => {
		expect(stripSurroundingQuotes('"/repo/a.ts"')).toBe('/repo/a.ts');
		expect(stripSurroundingQuotes('\'src/b.ts\'')).toBe('src/b.ts');
		expect(stripToolPathDecorators('@@src/a.ts')).toBe('src/a.ts');
		expect(stripToolPathDecorators('file:///repo/README.md')).toBe('/repo/README.md');
		expect(stripToolPathDecorators('"\u{00A0}@src/c.ts\u{2003}"')).toBe('src/c.ts');
		expect(expandHome('~/.ssh/id_rsa', '/home/alice')).toBe('/home/alice/.ssh/id_rsa');
		expect(expandHome('$HOME/.env', '/home/alice')).toBe('/home/alice/.env');
		// eslint-disable-next-line no-template-curly-in-string
		expect(expandHome('${HOME}/notes', '/home/alice')).toBe('/home/alice/notes');
		expect(expandHome('~other/file', '/home/alice')).toBe('~other/file');
	});

	it('computes dual-form lexical and ancestor-rebuilt real paths', () => {
		const resolver = (target: string) => {
			if (target === '/repo') {
				return '/real/repo';
			}

			return undefined;
		};

		expect(resolveExistingRealPath('/repo/new/nested/file.ts', resolver)).toBe('/real/repo/new/nested/file.ts');
		expect(normalizeToolPath('@file.ts', '/repo', resolver, '/home/alice')).toEqual({
			lexical: '/repo/file.ts',
			real: '/real/repo/file.ts',
		});
	});

	it('checks prefixes strictly without sibling-directory false positives', () => {
		expect(isPathWithinPrefix('/repo/src/a.ts', '/repo')).toBe(true);
		expect(isPathWithinPrefix('/repo-evil/a.ts', '/repo')).toBe(false);
		expect(isPathWithinPrefix('/repo', '/repo')).toBe(true);
	});

	it('rejects symlink escapes and resolves temp dirs and git common dir', async () => {
		const base = await mkdtemp(path.join(tmpdir(), 'pi-path-norm-'));
		const outside = await mkdtemp(path.join(tmpdir(), 'pi-path-out-'));
		tempDirs.push(base, outside);

		const secret = path.join(outside, 'secret.txt');
		await writeFile(secret, 'secret');
		const link = path.join(base, 'escape.txt');
		await symlink(secret, link);

		expect(isPathWithinDirectory(link, base)).toBe(false);
		expect(isPathWithinDirectory(path.join(base, 'new.txt'), base)).toBe(true);
		expect(resolveSystemTempDirs().length).toBeGreaterThan(0);

		const fakeGitDir = path.join(outside, 'worktree-git');
		const {mkdir} = await import('node:fs/promises');
		await mkdir(fakeGitDir, {recursive: true});
		await writeFile(path.join(fakeGitDir, 'commondir'), '..\n');
		await writeFile(path.join(base, '.git'), `gitdir: ${fakeGitDir}\n`);
		expect(resolveGitCommonDir(base)).toBe(path.resolve(fakeGitDir, '..'));
	});
});
