import path from 'node:path';
import {isRecord} from '../shared/guards.ts';
import {extractStructuredPaths, isPathWithinDirectory} from './safe-read.ts';
import {defaultResolveRealPath, type PathResolver} from './secret-gate.ts';

export type SessionRule =
	| {kind: 'bash-prefix'; cwd: string; prefix: string; label: string}
	| {kind: 'bash-exact'; cwd: string; command: string; label: string}
	| {kind: 'tool-dir'; toolName: string; directory: string; label: string}
	| {kind: 'tool'; toolName: string; label: string};

export type AllowlistCall = {
	toolName: string;
	input: unknown;
	cwd: string;
};

const shellTools = new Set(['bash', 'powershell']);
const pathScopedTools = new Set(['write', 'edit', 'read', 'ls', 'find', 'grep']);
// eslint-disable-next-line no-useless-escape, regexp/no-useless-escape
const shellMetaPattern = /[\n\r$\&\(\);<>`\|]/v;

const unsafePrefixBinaries = new Set([
	'sh',
	'bash',
	'zsh',
	'dash',
	'fish',
	'ksh',
	'pwsh',
	'powershell',
	'cmd',
	'node',
	'deno',
	'bun',
	'python',
	'python3',
	'ruby',
	'perl',
	'php',
	'lua',
	'awk',
	'sed',
	'xargs',
	'env',
	'eval',
	'exec',
	'nohup',
	'timeout',
	'sudo',
	'su',
	'doas',
	'rm',
	'rmdir',
	'mv',
	'chmod',
	'chown',
	'dd',
	'mkfs',
	'fdisk',
	'kill',
	'pkill',
	'killall',
	'curl',
	'wget',
	'nc',
	'ncat',
	'socat',
	'ssh',
	'scp',
	'rsync',
	'ftp',
	'sftp',
]);

const unsafeGitSubcommands = new Set([
	'push',
	'reset',
	'clean',
	'rebase',
	'filter-branch',
	'filter-repo',
	'config',
	'remote',
	'gc',
	'prune',
	'checkout',
	'restore',
]);

const execPackageManagers = new Set(['npx', 'pnpx', 'bunx']);
const packageManagers = new Set(['npm', 'pnpm', 'yarn']);
const subcommandBinaries = new Set([
	'cargo',
	'go',
	'docker',
	'kubectl',
	'gh',
	'brew',
	'uv',
	'pip',
	'poetry',
	'terraform',
	'helm',
	'dotnet',
	'mix',
	'bundle',
	'composer',
	'vitest',
	'jest',
	'turbo',
	'nx',
]);
const subcommandTokenPattern = /^[a-z][\-0-9:a-z]*$/v;
const unsafePmSubcommands = new Set([
	'install',
	'i',
	'add',
	'ci',
	'publish',
	'exec',
	'dlx',
	'link',
	'uninstall',
	'remove',
]);

function normalizeCommand(command: string): string {
	return command.trim().replaceAll(/\s+/gv, ' ');
}

function extractCommand(input: unknown): string | undefined {
	if (!isRecord(input) || typeof input.command !== 'string') {
		return undefined;
	}

	return input.command;
}

function binaryName(token: string): string {
	return path.posix.basename(token.replaceAll('\\', '/')).toLowerCase();
}

function deriveGitPrefix(first: string, second: string | undefined): string | undefined {
	if (second === undefined || second.startsWith('-') || unsafeGitSubcommands.has(second.toLowerCase())) {
		return undefined;
	}

	return `${first} ${second}`;
}

function deriveBashPrefix(tokens: string[]): string | undefined {
	const first = tokens.at(0);
	if (first === undefined) {
		return undefined;
	}

	const bin = binaryName(first);
	if (unsafePrefixBinaries.has(bin) || execPackageManagers.has(bin)) {
		return undefined;
	}

	const second = tokens.at(1);
	if (bin === 'git') {
		return deriveGitPrefix(first, second);
	}

	if (packageManagers.has(bin)) {
		return derivePackageManagerPrefix(tokens, first, second);
	}

	if (subcommandBinaries.has(bin) && second !== undefined && subcommandTokenPattern.test(second)) {
		return `${first} ${second}`;
	}

	return first;
}

function derivePackageManagerPrefix(tokens: string[], first: string, second: string | undefined): string | undefined {
	if (second === undefined || second.startsWith('-')) {
		return undefined;
	}

	const sub = second.toLowerCase();
	if (unsafePmSubcommands.has(sub)) {
		return undefined;
	}

	const third = tokens.at(2);
	if (sub === 'run' && third !== undefined && !third.startsWith('-')) {
		return `${first} ${second} ${third}`;
	}

	return `${first} ${second}`;
}

function deriveBashRule(input: unknown, cwd: string): SessionRule {
	const raw = extractCommand(input);
	const exact = raw?.trim() ?? '';
	if (exact === '' || shellMetaPattern.test(exact)) {
		return {
			kind: 'bash-exact',
			cwd,
			command: exact,
			label: `command "${exact.slice(0, 60)}"`,
		};
	}

	const normalized = normalizeCommand(exact);
	const prefix = deriveBashPrefix(normalized.split(' '));
	if (prefix === undefined) {
		return {
			kind: 'bash-exact',
			cwd,
			command: exact,
			label: `command "${exact.slice(0, 60)}"`,
		};
	}

	return {
		kind: 'bash-prefix', cwd, prefix, label: `${prefix} *`,
	};
}

function derivePathRule(toolName: string, input: unknown, cwd: string, resolveRealPath: PathResolver): SessionRule {
	const extracted = extractStructuredPaths(input);
	const firstPath = extracted.ok ? extracted.paths.at(0) : undefined;
	if (firstPath === undefined) {
		return {kind: 'tool', toolName, label: toolName};
	}

	if (isPathWithinDirectory(firstPath, cwd, resolveRealPath)) {
		const absCwd = path.resolve(cwd);
		return {
			kind: 'tool-dir',
			toolName,
			directory: absCwd,
			label: `${toolName} in ${path.basename(absCwd)}`,
		};
	}

	const directory = path.dirname(path.resolve(cwd, firstPath));
	return {
		kind: 'tool-dir', toolName, directory, label: `${toolName} in ${directory}`,
	};
}

export function deriveSessionRule(
	toolName: string,
	input: unknown,
	cwd: string,
	resolveRealPath: PathResolver = defaultResolveRealPath,
): SessionRule {
	if (shellTools.has(toolName)) {
		return deriveBashRule(input, path.resolve(cwd));
	}

	if (pathScopedTools.has(toolName)) {
		return derivePathRule(toolName, input, cwd, resolveRealPath);
	}

	return {kind: 'tool', toolName, label: toolName};
}

function ruleKey(rule: SessionRule): string {
	switch (rule.kind) {
		case 'bash-prefix': {
			return `bash-prefix:${rule.cwd}:${rule.prefix}`;
		}

		case 'bash-exact': {
			return `bash-exact:${rule.cwd}:${rule.command}`;
		}

		case 'tool-dir': {
			return `tool-dir:${rule.toolName}:${rule.directory}`;
		}

		case 'tool': {
			return `tool:${rule.toolName}`;
		}
	}
}

export function matchesRule(
	rule: SessionRule,
	call: AllowlistCall,
	resolveRealPath: PathResolver = defaultResolveRealPath,
): boolean {
	switch (rule.kind) {
		case 'bash-prefix': {
			return matchesBashPrefix(rule, call);
		}

		case 'bash-exact': {
			const command = extractCommand(call.input);
			return shellTools.has(call.toolName) && path.resolve(call.cwd) === rule.cwd && command?.trim() === rule.command;
		}

		case 'tool-dir': {
			return matchesToolDir(rule, call, resolveRealPath);
		}

		case 'tool': {
			return call.toolName === rule.toolName;
		}
	}
}

function matchesBashPrefix(rule: Extract<SessionRule, {kind: 'bash-prefix'}>, call: AllowlistCall): boolean {
	if (!shellTools.has(call.toolName) || path.resolve(call.cwd) !== rule.cwd) {
		return false;
	}

	const command = extractCommand(call.input);
	if (command === undefined || shellMetaPattern.test(command)) {
		return false;
	}

	const normalized = normalizeCommand(command);
	return normalized === rule.prefix || normalized.startsWith(`${rule.prefix} `);
}

function matchesToolDir(
	rule: Extract<SessionRule, {kind: 'tool-dir'}>,
	call: AllowlistCall,
	resolveRealPath: PathResolver,
): boolean {
	if (call.toolName !== rule.toolName) {
		return false;
	}

	const extracted = extractStructuredPaths(call.input);
	if (!extracted.ok || extracted.paths.length === 0) {
		return false;
	}

	return extracted.paths.every(targetPath => isPathWithinDirectory(targetPath, rule.directory, resolveRealPath));
}

export class SessionAllowlist {
	private readonly rules = new Map<string, SessionRule>();

	constructor(private readonly resolveRealPath: PathResolver = defaultResolveRealPath) {}

	add(rule: SessionRule): void {
		this.rules.set(ruleKey(rule), rule);
	}

	matches(call: AllowlistCall): SessionRule | undefined {
		for (const rule of this.rules.values()) {
			if (matchesRule(rule, call, this.resolveRealPath)) {
				return rule;
			}
		}

		return undefined;
	}

	list(): readonly SessionRule[] {
		// eslint-disable-next-line unicorn/prefer-iterator-to-array -- Iterator#toArray needs a newer lib than the project targets.
		return [...this.rules.values()];
	}

	clear(): void {
		this.rules.clear();
	}
}
