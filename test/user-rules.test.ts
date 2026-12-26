import {describe, expect, it} from 'vitest';
import {
	checkDenyPaths,
	compileRulePattern,
	compileRules,
	isIgnoredTool,
	matchesCompiledRules,
	normalizeToolName,
} from '../src/policy/user-rules.ts';

const identity = (target: string) => target;

describe('user-rules', () => {
	it('compiles standard JSON regexes and /pattern/flags syntax while rejecting invalid patterns', () => {
		expect(compileRulePattern('npm test [;&|]').ok).toBe(true);
		expect(compileRulePattern('[a-z-]+').ok).toBe(true);
		expect(compileRulePattern('/^bash:git status$/i').ok).toBe(true);
		expect(compileRulePattern('').ok).toBe(false);
		expect(compileRulePattern('[unclosed').ok).toBe(false);
		expect(compileRulePattern('/abc/z').ok).toBe(false);
	});

	it('matches compiled rules against raw and normalized tool paths and commands', () => {
		const compiled = compileRules(['^write:/repo/src(?:/|$)', String.raw`^bash:npm test(?:\s|$)`], ['^bash:npm publish']);
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) {
			return;
		}

		expect(matchesCompiledRules({toolName: 'write', input: {path: 'src/app.ts'}, cwd: '/repo'}, compiled.value.allow)).toBeDefined();
		expect(matchesCompiledRules({toolName: 'write', input: {path: 'README.md'}, cwd: '/repo'}, compiled.value.allow)).toBeUndefined();
		expect(matchesCompiledRules({toolName: 'bash', input: {command: 'npm test -- --run'}, cwd: '/repo'}, compiled.value.allow)).toBeDefined();
		expect(matchesCompiledRules({toolName: 'bash', input: {command: 'npm publish'}, cwd: '/repo'}, compiled.value.deny)).toBeDefined();
	});

	it('normalizes tool names and restricts ignoreTools to non-builtin tools', () => {
		expect(normalizeToolName('mcp:github.search')).toBe('mcp_github_search');
		expect(isIgnoredTool('mcp:github.search', ['mcp_github_search'])).toBe(true);
		expect(isIgnoredTool('bash', ['bash'])).toBe(false);
		expect(isIgnoredTool('read', ['read'])).toBe(false);
		expect(isIgnoredTool('write', ['write'])).toBe(false);
		expect(isIgnoredTool('edit', ['edit'])).toBe(false);
	});

	it('detects denyPaths across direct paths, shell tokens, and broad scope tools', () => {
		expect(checkDenyPaths({toolName: 'read', input: {path: 'secrets/key.txt'}, cwd: '/repo'}, ['secrets'], identity).matched).toBe(true);
		expect(checkDenyPaths({toolName: 'grep', input: {path: '.'}, cwd: '/repo'}, ['/repo/secrets'], identity).matched).toBe(true);
		expect(checkDenyPaths({toolName: 'ls', input: {}, cwd: '/repo'}, ['secrets'], identity).matched).toBe(true);
		expect(checkDenyPaths({toolName: 'bash', input: {command: 'cat ./secrets/a.txt'}, cwd: '/repo'}, ['secrets'], identity).matched).toBe(true);
		expect(checkDenyPaths({toolName: 'read', input: {path: 'src/index.ts'}, cwd: '/repo'}, ['secrets'], identity).matched).toBe(false);
	});
});
