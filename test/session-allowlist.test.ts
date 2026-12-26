import {describe, expect, it} from 'vitest';
import {
	deriveSessionRule,
	matchesRule,
	SessionAllowlist,
} from '../src/policy/session-allowlist.ts';

const identity = (target: string) => target;

describe('session-allowlist', () => {
	it('derives bash-prefix rules for safe commands and rejects metacharacters on match', () => {
		const rule = deriveSessionRule('bash', {command: 'npm test -- --run'}, '/repo', identity);
		expect(rule).toEqual({
			kind: 'bash-prefix', cwd: '/repo', prefix: 'npm test', label: 'npm test *',
		});

		expect(matchesRule(rule, {toolName: 'bash', input: {command: 'npm test'}, cwd: '/repo'}, identity)).toBe(true);
		expect(matchesRule(rule, {toolName: 'bash', input: {command: 'npm test test/foo.ts'}, cwd: '/repo'}, identity)).toBe(true);
		expect(matchesRule(rule, {toolName: 'bash', input: {command: 'npm test && rm -rf /'}, cwd: '/repo'}, identity)).toBe(false);
		expect(matchesRule(rule, {toolName: 'bash', input: {command: 'npm test | cat'}, cwd: '/repo'}, identity)).toBe(false);
		expect(matchesRule(rule, {toolName: 'bash', input: {command: 'npm test $(whoami)'}, cwd: '/repo'}, identity)).toBe(false);
		expect(matchesRule(rule, {toolName: 'bash', input: {command: 'npm test'}, cwd: '/other'}, identity)).toBe(false);
	});

	it('uses 3-token prefix for package manager run scripts', () => {
		const rule = deriveSessionRule('bash', {command: 'pnpm run lint --fix'}, '/repo', identity);
		expect(rule).toEqual({
			kind: 'bash-prefix', cwd: '/repo', prefix: 'pnpm run lint', label: 'pnpm run lint *',
		});
		expect(matchesRule(rule, {toolName: 'bash', input: {command: 'pnpm run build'}, cwd: '/repo'}, identity)).toBe(false);
	});

	it('uses single-token prefixes for plain binaries and two-token prefixes for subcommand CLIs', () => {
		const echoRule = deriveSessionRule('bash', {command: 'echo hello-world'}, '/repo', identity);
		expect(echoRule).toEqual({
			kind: 'bash-prefix', cwd: '/repo', prefix: 'echo', label: 'echo *',
		});
		expect(matchesRule(echoRule, {toolName: 'bash', input: {command: 'echo second-call'}, cwd: '/repo'}, identity)).toBe(true);
		expect(matchesRule(echoRule, {toolName: 'bash', input: {command: 'echo hi && ls'}, cwd: '/repo'}, identity)).toBe(false);

		const pytestRule = deriveSessionRule('bash', {command: 'pytest tests/test_a.py'}, '/repo', identity);
		expect(pytestRule).toEqual({
			kind: 'bash-prefix', cwd: '/repo', prefix: 'pytest', label: 'pytest *',
		});
		expect(matchesRule(pytestRule, {toolName: 'bash', input: {command: 'pytest tests/test_b.py'}, cwd: '/repo'}, identity)).toBe(true);

		expect(deriveSessionRule('bash', {command: 'cargo test foo'}, '/repo', identity)).toEqual({
			kind: 'bash-prefix', cwd: '/repo', prefix: 'cargo test', label: 'cargo test *',
		});
		expect(deriveSessionRule('bash', {command: 'vitest run a.test.ts'}, '/repo', identity)).toEqual({
			kind: 'bash-prefix', cwd: '/repo', prefix: 'vitest run', label: 'vitest run *',
		});
		expect(deriveSessionRule('bash', {command: 'vitest a.test.ts'}, '/repo', identity)).toEqual({
			kind: 'bash-prefix', cwd: '/repo', prefix: 'vitest', label: 'vitest *',
		});
	});

	it('falls back to bash-exact for unsafe binaries, subcommands, and compound commands', () => {
		const cases = [
			'python3 -c "print(1)"',
			'node script.js',
			'bash -c "ls"',
			'git push origin main',
			'git reset --hard HEAD~1',
			'npm install lodash',
			'npx vitest run',
			'curl https://example.com',
			'rm file.txt',
			'npm test && echo done',
		];

		for (const command of cases) {
			const rule = deriveSessionRule('bash', {command}, '/repo', identity);
			expect(rule.kind, command).toBe('bash-exact');
		}
	});

	it('scopes write/edit inside cwd to cwd and outside cwd to parent directory', () => {
		const insideRule = deriveSessionRule('write', {path: 'src/a.ts', content: 'x'}, '/repo', identity);
		expect(insideRule).toEqual({
			kind: 'tool-dir', toolName: 'write', directory: '/repo', label: 'write in repo',
		});
		expect(matchesRule(insideRule, {toolName: 'write', input: {path: 'src/b.ts'}, cwd: '/repo'}, identity)).toBe(true);
		expect(matchesRule(insideRule, {toolName: 'write', input: {path: '../other.ts'}, cwd: '/repo'}, identity)).toBe(false);

		const escapeResolver = (target: string) => (target === '/repo/symlink.ts' ? '/etc/passwd' : target);
		expect(matchesRule(insideRule, {toolName: 'write', input: {path: 'symlink.ts'}, cwd: '/repo'}, escapeResolver)).toBe(false);

		const outsideRule = deriveSessionRule('edit', {path: '/tmp/notes/todo.md'}, '/repo', identity);
		expect(outsideRule).toEqual({
			kind: 'tool-dir', toolName: 'edit', directory: '/tmp/notes', label: 'edit in /tmp/notes',
		});
	});

	it('deduplicates rules and supports clear()', () => {
		const list = new SessionAllowlist(identity);
		const rule = deriveSessionRule('mcp_deploy', {env: 'staging'}, '/repo', identity);
		list.add(rule);
		list.add(rule);

		expect(list.list()).toHaveLength(1);
		expect(list.matches({toolName: 'mcp_deploy', input: {}, cwd: '/repo'})).toEqual(rule);

		list.clear();
		expect(list.list()).toHaveLength(0);
	});
});
