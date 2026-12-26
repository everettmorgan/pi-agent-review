import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {checkSelfProtection} from '../src/policy/self-protection.ts';

const identity = (target: string) => target;
const options = {
	agentDir: '/home/alice/.pi/agent',
	extensionRoot: '/home/alice/.pi/agent/extensions/pi-auto-guard',
	resolveRealPath: identity,
};

describe('checkSelfProtection', () => {
	it('blocks reading and writing auth.json directly, via scope tools, or via shell', () => {
		const auth = path.join(options.agentDir, 'auth.json');
		expect(checkSelfProtection({toolName: 'read', input: {path: auth}, cwd: '/repo'}, options).action).toBe('deny');
		expect(checkSelfProtection({toolName: 'write', input: {path: auth, content: '{}'}, cwd: '/repo'}, options).action).toBe('deny');
		expect(checkSelfProtection({toolName: 'grep', input: {path: options.agentDir}, cwd: '/repo'}, options).action).toBe('deny');
		expect(checkSelfProtection({toolName: 'bash', input: {command: `cat ${auth}`}, cwd: '/repo'}, options).action).toBe('deny');
	});

	it('blocks modifying auto-guard and legacy agent-review configs, extensions, npm dir, git hooks/config, and extension root', () => {
		const writeTargets = [
			'/home/alice/.pi/agent/auto-guard/config.json',
			'/home/alice/.pi/agent/agent-review/config.json',
			'/home/alice/.pi/agent/settings.json',
			'/home/alice/.pi/agent/extensions/evil.ts',
			'/home/alice/.pi/agent/npm/package.json',
			'/repo/.pi/auto-guard.json',
			'/repo/.pi/agent-review.json',
			'/repo/.pi/settings.json',
			'/repo/.pi/extensions/evil.ts',
			'/repo/.git/hooks/pre-commit',
			'/repo/.git/config',
			'/repo/.gitmodules',
			'/home/alice/.pi/agent/extensions/pi-auto-guard/src/index.ts',
		];

		for (const target of writeTargets) {
			expect(checkSelfProtection({toolName: 'write', input: {path: target, content: 'x'}, cwd: '/repo'}, options).action, target).toBe('deny');
			expect(checkSelfProtection({toolName: 'bash', input: {command: `echo x > ${target}`}, cwd: '/repo'}, options).action, `redirect:${target}`).toBe('deny');
		}
	});

	it('blocks mutating shell commands on protected paths and nested generic tool payloads', () => {
		expect(checkSelfProtection({toolName: 'bash', input: {command: 'rm -rf /repo/.git/hooks'}, cwd: '/repo'}, options).action).toBe('deny');
		expect(checkSelfProtection({toolName: 'bash', input: {command: 'sed -i s/true/false/ /repo/.pi/auto-guard.json'}, cwd: '/repo'}, options).action).toBe('deny');
		expect(checkSelfProtection({toolName: 'bash', input: {command: 'sed -i s/true/false/ /repo/.pi/agent-review.json'}, cwd: '/repo'}, options).action).toBe('deny');
		expect(checkSelfProtection({toolName: 'custom_tool', input: {nested: {target: '/home/alice/.pi/agent/auth.json'}}, cwd: '/repo'}, options).action).toBe('deny');
	});

	it('allows reading non-auth config/docs and normal project writes', () => {
		expect(checkSelfProtection({toolName: 'read', input: {path: '/repo/.pi/auto-guard.json'}, cwd: '/repo'}, options).action).toBe('allow');
		expect(checkSelfProtection({toolName: 'write', input: {path: '/repo/src/index.ts', content: 'export {};'}, cwd: '/repo'}, options).action).toBe('allow');
		expect(checkSelfProtection({toolName: 'bash', input: {command: 'cat /repo/README.md'}, cwd: '/repo'}, options).action).toBe('allow');
	});
});
