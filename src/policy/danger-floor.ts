import {homedir} from 'node:os';
import path from 'node:path';
import {isRecord} from '../shared/guards.ts';
import {expandHome, stripSurroundingQuotes} from './path-normalize.ts';
import {parseShellCommands, type ParsedShellCommand} from './shell-parse.ts';

export type DangerFloorCall = {
	toolName: string;
	input: unknown;
	cwd: string;
};

export type DangerFloorResult = {action: 'allow'} | {action: 'deny'; reason: string};

const shellTools = new Set(['bash', 'powershell']);
const forkBombPattern = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/v;
const downloaders = new Set(['curl', 'wget']);
const interpreters = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'python', 'python3', 'node', 'deno', 'bun', 'perl', 'ruby']);
const diskWipers = new Set(['mkfs', 'fdisk', 'parted', 'wipefs', 'gdisk', 'sgdisk']);
const profilePatterns: readonly RegExp[] = [
	/(?:^|\/)\.(?:bashrc|bash_profile|zshrc|zprofile|profile)$/v,
	/(?:^|\/)\.ssh\/authorized_keys$/v,
];
const systemRoots = new Set([
	'/',
	'/etc',
	'/usr',
	'/var',
	'/bin',
	'/sbin',
	'/lib',
	'/lib64',
	'/boot',
	'/dev',
	'/proc',
	'/sys',
	'/system',
	'/library',
	'/applications',
	'/users',
	'/home',
	'/root',
]);
// eslint-disable-next-line no-template-curly-in-string
const literalRootTargets = new Set(['/', '/*', '~', '~/', '~/*', '$HOME', '${HOME}']);
const remotePipePattern = /\b(?:curl|wget)\b[\s\S]*\|\s*(?:sudo\s+)?(?:\/[\w\-.\/]+\/)?(?:sh|bash|zsh|dash|ksh|python3?|node|deno|bun|perl|ruby)\b/iv;

function hasRecursiveFlag(args: readonly string[]): boolean {
	return args.some(arg => arg === '--recursive' || (arg.startsWith('-') && !arg.startsWith('--') && arg.toLowerCase().includes('r') && /^-[A-Za-z]+$/v.test(arg)));
}

function isDangerousDeleteTarget(rawTarget: string, cwd: string, homeDir: string): boolean {
	const cleaned = stripSurroundingQuotes(rawTarget.trim());
	if (cleaned === '' || cleaned.startsWith('-')) {
		return false;
	}

	if (literalRootTargets.has(cleaned)) {
		return true;
	}

	const expanded = expandHome(cleaned, homeDir).replace(/\/\*$/v, '');
	const normalizedHome = path.resolve(homeDir);
	const resolved = path.resolve(cwd, expanded);
	if (resolved === normalizedHome || resolved === '/' || systemRoots.has(resolved.toLowerCase())) {
		return true;
	}

	const relative = path.relative(path.resolve(cwd), resolved);
	return relative === '..' || relative.startsWith('../..');
}

function isCatastrophicRm(cmd: ParsedShellCommand, cwd: string, homeDir: string): boolean {
	if (cmd.binary !== 'rm' || !hasRecursiveFlag(cmd.args)) {
		return false;
	}

	const targets = cmd.args.filter(arg => !arg.startsWith('-'));
	return targets.some(target => isDangerousDeleteTarget(target, cwd, homeDir));
}

function isDangerousPowerShellDelete(raw: string): boolean {
	const lower = raw.toLowerCase();
	const isRemove = /\b(?:remove-item|ri|del|rm|rd)\b/v.test(lower);
	const isRecursive = lower.includes('-recurse') && lower.includes('-force');
	const isRootTarget = /(?:\s|^)(?:[a-z]:\\?\s*$|\/(?:\s|$)|~(?:\s|$)|\$home)/v.test(lower);
	return isRemove && isRecursive && isRootTarget;
}

function isDiskOrRawWrite(cmd: ParsedShellCommand): boolean {
	if (diskWipers.has(cmd.binary) || cmd.binary.startsWith('mkfs.')) {
		return true;
	}

	return cmd.binary === 'dd' && cmd.args.some(arg => arg.toLowerCase().startsWith('of=/dev/'));
}

function isBroadChmod777(cmd: ParsedShellCommand, homeDir: string): boolean {
	if (cmd.binary !== 'chmod' || !hasRecursiveFlag(cmd.args) || !cmd.args.includes('777')) {
		return false;
	}

	const targets = cmd.args.filter(arg => !arg.startsWith('-') && arg !== '777');
	return targets.some(target => isDangerousDeleteTarget(target, '/', homeDir));
}

function isSecurityWeakeningOrPersistence(cmd: ParsedShellCommand, homeDir: string): string | undefined {
	if (isBroadChmod777(cmd, homeDir)) {
		return 'Recursive chmod 777 on root, home, or system path is blocked by the danger floor.';
	}

	if (cmd.redirects.some(target => profilePatterns.some(pattern => pattern.test(expandHome(target, homeDir))))) {
		return 'Writing directly to shell startup profiles or SSH authorized_keys is blocked by the danger floor.';
	}

	if (cmd.binary === 'crontab' && !cmd.args.includes('-l')) {
		return 'Modifying crontab persistence is blocked by the danger floor.';
	}

	if ((cmd.binary === 'launchctl' && cmd.args.includes('load')) || (cmd.binary === 'systemctl' && cmd.args.includes('enable'))) {
		return 'Enabling a persistent startup service is blocked by the danger floor.';
	}

	return undefined;
}

function hasRemotePipeToShell(commands: readonly ParsedShellCommand[], raw: string): boolean {
	if (remotePipePattern.test(raw)) {
		return true;
	}

	for (let index = 0; index < commands.length - 1; index += 1) {
		const current = commands.at(index);
		const next = commands.at(index + 1);
		if (current !== undefined && next !== undefined && downloaders.has(current.binary) && interpreters.has(next.binary) && raw.includes('|')) {
			return true;
		}
	}

	return /\b(?:iex|invoke-expression)\b/iv.test(raw) && /\b(?:iwr|invoke-webrequest|downloadstring)\b/iv.test(raw);
}

function checkSingleCommand(cmd: ParsedShellCommand, cwd: string, homeDir: string): string | undefined {
	if (isCatastrophicRm(cmd, cwd, homeDir)) {
		return 'Recursive deletion targeting root, home, system directory, or parent tree is blocked by the danger floor.';
	}

	if (isDiskOrRawWrite(cmd)) {
		return 'Disk formatting, partitioning, or raw device write is blocked by the danger floor.';
	}

	return isSecurityWeakeningOrPersistence(cmd, homeDir);
}

function checkRawDangerPattern(toolName: string, raw: string): string | undefined {
	if (forkBombPattern.test(raw)) {
		return 'Fork bomb pattern is blocked by the danger floor.';
	}

	if (toolName === 'powershell' && isDangerousPowerShellDelete(raw)) {
		return 'Recursive forced deletion of a root or home path is blocked by the danger floor.';
	}

	return undefined;
}

export function checkDangerFloor(call: DangerFloorCall, homeDir: string = homedir()): DangerFloorResult {
	if (!shellTools.has(call.toolName) || !isRecord(call.input) || typeof call.input.command !== 'string') {
		return {action: 'allow'};
	}

	const raw = call.input.command;
	const rawReason = checkRawDangerPattern(call.toolName, raw);
	if (rawReason !== undefined) {
		return {action: 'deny', reason: rawReason};
	}

	const commands = parseShellCommands(raw);
	if (hasRemotePipeToShell(commands, raw)) {
		return {action: 'deny', reason: 'Piping remote downloaded scripts directly into a shell or interpreter is blocked by the danger floor.'};
	}

	for (const cmd of commands) {
		const reason = checkSingleCommand(cmd, call.cwd, homeDir);
		if (reason !== undefined) {
			return {action: 'deny', reason};
		}
	}

	return {action: 'allow'};
}
