import type {ExtensionCommandContext, RegisteredCommand} from '@earendil-works/pi-coding-agent';
import {getAuditDir} from './audit/audit-log.ts';
import {
	getGlobalConfigPath,
	loadEffectiveConfig,
	resolveAgentDir,
	setReviewerModel,
	setReviewScope,
	type AgentReviewConfig,
	type EffectiveConfigResult,
	type OutputMode,
} from './config.ts';
import {checkDangerFloor} from './policy/danger-floor.ts';
import {scanOutputDeterministic} from './policy/output-scanner.ts';
import {isSafeLocalRead} from './policy/safe-read.ts';
import {checkSecretGate} from './policy/secret-gate.ts';
import {checkSelfProtection} from './policy/self-protection.ts';
import {
	checkDenyPaths,
	compileRules,
	isIgnoredTool,
	matchesCompiledRules,
} from './policy/user-rules.ts';
import {reviewToolCall} from './review/input-reviewer.ts';
import {formatCost} from './review/model-call.ts';
import type {RuntimeState} from './runtime-state.ts';
import {errorMessage} from './shared/guards.ts';
import {openConfigMenu, openModelPicker, openOutputModePicker} from './ui/pickers.ts';
import {updateStatusBar} from './ui/review-log.ts';

const usage = [
	'Usage: /agent-review status | setup | on | off | config | input on|off',
	'| output hybrid|all|deterministic|off|on | model [current|provider/model]',
	'| rules [clear] | test <tool-name> <json-args>',
].join(' ');
const validOutputArgs = new Set<string>(['hybrid', 'all', 'deterministic', 'off', 'on']);

function isProjectTrustedSafe(context: ExtensionCommandContext): boolean {
	const candidate = context as {isProjectTrusted?: () => boolean};
	return typeof candidate.isProjectTrusted === 'function' && candidate.isProjectTrusted();
}

async function loadCurrentConfig(state: RuntimeState, context: ExtensionCommandContext): Promise<EffectiveConfigResult> {
	return loadEffectiveConfig({
		cwd: context.cwd,
		isProjectTrusted: isProjectTrustedSafe(context),
		globalPath: getGlobalConfigPath(),
		modelOverride: state.modelOverride,
	});
}

function handleToggle(state: RuntimeState, context: ExtensionCommandContext, isEnabled: boolean): void {
	state.isReviewEnabled = isEnabled;
	updateStatusBar(context, state);
	context.ui.notify(`Agent Review ${isEnabled ? 'enabled' : 'disabled'} for this session.`, 'info');
}

async function handleRules(state: RuntimeState, context: ExtensionCommandContext, subargument: string): Promise<void> {
	if (subargument === 'clear') {
		state.allowlist.clear();
		context.ui.notify('Cleared all session allowlist rules.', 'info');
		return;
	}

	if (subargument !== '') {
		context.ui.notify('Usage: /agent-review rules [clear]', 'error');
		return;
	}

	const config = await loadCurrentConfig(state, context);
	const sessionRules = state.allowlist.list();
	const lines = [
		`Session rules (${String(sessionRules.length)}):`,
		...(sessionRules.length === 0 ? ['- (none)'] : sessionRules.map(rule => `- ${rule.label}`)),
	];
	if (config.ok) {
		lines.push(
			'',
			`Configured allow rules: ${String(config.value.policy.allow.length)}`,
			`Configured deny rules: ${String(config.value.policy.deny.length)}`,
			`Protected denyPaths: ${String(config.value.policy.denyPaths.length)}`,
			`Ignored uncovered tools: ${config.value.policy.ignoreTools.length > 0 ? config.value.policy.ignoreTools.join(', ') : '(none)'}`,
		);
	}

	context.ui.notify(lines.join('\n'), 'info');
}

async function applyScope(
	context: ExtensionCommandContext,
	scope: {input?: boolean; output?: boolean; outputMode?: OutputMode; audit?: boolean; builtinDenyFloor?: boolean},
): Promise<void> {
	const result = await setReviewScope(getGlobalConfigPath(), scope);
	if (result.ok) {
		const {review, policy} = result.value;
		context.ui.notify(
			`Saved: input=${String(review.input)}, outputMode=${review.outputMode}, builtinDenyFloor=${String(policy.builtinDenyFloor)}, audit=${String(review.audit)}.`,
			'info',
		);
	} else {
		context.ui.notify(`Agent Review: ${result.error}`, 'error');
	}
}

async function handleOutputArg(context: ExtensionCommandContext, argument: string): Promise<void> {
	if (!validOutputArgs.has(argument)) {
		context.ui.notify('Usage: /agent-review output hybrid|all|deterministic|off|on', 'error');
		return;
	}

	const mode: OutputMode = argument === 'on' ? 'hybrid' : (argument as OutputMode);
	await applyScope(context, {outputMode: mode, output: mode !== 'off'});
}

async function handleConfigMenu(context: ExtensionCommandContext, config: EffectiveConfigResult): Promise<void> {
	if (!config.ok) {
		context.ui.notify(`Agent Review config error: ${config.error}`, 'error');
		return;
	}

	if (!context.hasUI) {
		context.ui.notify('Interactive UI unavailable; use /agent-review input on|off or /agent-review output hybrid|all|deterministic|off.', 'error');
		return;
	}

	const scope = await openConfigMenu(context, config.value);
	if (scope !== undefined) {
		await applyScope(context, scope);
	}
}

async function applyModelSpec(context: ExtensionCommandContext, spec: string): Promise<void> {
	const result = await setReviewerModel(getGlobalConfigPath(), spec);
	if (result.ok) {
		context.ui.notify(`Reviewer model set to ${result.value.reviewer.provider}/${result.value.reviewer.model}.`, 'info');
	} else {
		context.ui.notify(`Agent Review: ${result.error}`, 'error');
	}
}

async function handleModel(context: ExtensionCommandContext, config: EffectiveConfigResult, spec: string): Promise<void> {
	if (spec !== '') {
		await applyModelSpec(context, spec);
		return;
	}

	if (!config.ok) {
		context.ui.notify(`Agent Review config error: ${config.error}`, 'error');
		return;
	}

	if (!context.hasUI) {
		context.ui.notify(`Agent Review reviewer model: ${config.value.reviewer.provider}/${config.value.reviewer.model}`, 'info');
		return;
	}

	const choice = await openModelPicker(context, config.value);
	if (choice !== undefined) {
		await applyModelSpec(context, choice);
	}
}

function runSelfCheck(cwd: string): string[] {
	const hasSecretGate = checkSecretGate({toolName: 'read', input: {path: '.env'}, cwd}).action === 'deny';
	const hasDangerFloor = checkDangerFloor({toolName: 'bash', input: {command: 'rm -rf /'}, cwd}).action === 'deny';
	const hasOutputDlp = scanOutputDeterministic('AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE').kind === 'definite-leak';
	return [
		'Self-check:',
		`- Secret gate (.env): ${hasSecretGate ? 'PASS' : 'FAIL'}`,
		`- Danger floor (rm -rf /): ${hasDangerFloor ? 'PASS' : 'FAIL'}`,
		`- Output DLP (AWS key): ${hasOutputDlp ? 'PASS' : 'FAIL'}`,
	];
}

async function handleSetup(context: ExtensionCommandContext, config: EffectiveConfigResult): Promise<void> {
	if (!config.ok) {
		context.ui.notify(`Agent Review config error: ${config.error}`, 'error');
		return;
	}

	if (!context.hasUI) {
		context.ui.notify(['Interactive setup requires a UI.', '', ...runSelfCheck(context.cwd)].join('\n'), 'info');
		return;
	}

	const modelChoice = await openModelPicker(context, config.value);
	if (modelChoice !== undefined) {
		await applyModelSpec(context, modelChoice);
	}

	const modeChoice = await openOutputModePicker(context, config.value.review.outputMode);
	if (modeChoice !== undefined) {
		await applyScope(context, {input: true, outputMode: modeChoice, output: modeChoice !== 'off'});
	}

	context.ui.notify(['Agent Review setup complete.', '', ...runSelfCheck(context.cwd)].join('\n'), 'info');
}

function checkDryRunFloor(config: AgentReviewConfig, call: {toolName: string; input: unknown; cwd: string}): string | undefined {
	const selfCheck = checkSelfProtection(call, {agentDir: resolveAgentDir()});
	if (selfCheck.action === 'deny') {
		return `Self-protected: ${call.toolName}\n\n${selfCheck.reason}`;
	}

	const gate = checkSecretGate(call);
	if (gate.action === 'deny') {
		return `Hard-denied: ${call.toolName}\n\n${gate.reason}`;
	}

	if (config.policy.builtinDenyFloor) {
		const floor = checkDangerFloor(call);
		if (floor.action === 'deny') {
			return `Danger-floor denied: ${call.toolName}\n\n${floor.reason}`;
		}
	}

	const denyPathHit = checkDenyPaths(call, config.policy.denyPaths);
	return denyPathHit.matched ? `Would ask user (denyPaths): ${call.toolName}\n\n${denyPathHit.reason ?? 'Touches protected path.'}` : undefined;
}

function checkDryRunRules(state: RuntimeState, config: AgentReviewConfig, call: {toolName: string; input: unknown; cwd: string}): string | undefined {
	const compiled = compileRules(config.policy.allow, config.policy.deny);
	if (!compiled.ok) {
		return `Invalid rules: ${compiled.error}`;
	}

	const denyMatch = matchesCompiledRules(call, compiled.value.deny);
	if (denyMatch !== undefined) {
		return `Rule-denied: ${call.toolName}\n\nMatched policy.deny ${denyMatch.toString()}`;
	}

	const sessionMatch = state.allowlist.matches(call);
	if (sessionMatch !== undefined) {
		return `Session-allowed: ${call.toolName}\n\nMatched rule: ${sessionMatch.label}`;
	}

	if (isIgnoredTool(call.toolName, config.policy.ignoreTools)) {
		return `Ignored (allowed): ${call.toolName}\n\nMatched policy.ignoreTools.`;
	}

	const allowMatch = matchesCompiledRules(call, compiled.value.allow);
	if (allowMatch !== undefined) {
		return `Rule-allowed: ${call.toolName}\n\nMatched policy.allow ${allowMatch.toString()}`;
	}

	if (isSafeLocalRead(call, {allowExternalReadDirs: config.policy.allowExternalReadDirs, allowTempDir: config.policy.allowTempDir})) {
		return `Fast-allowed: ${call.toolName}\n\nWorkspace-local or allowed read-only operation.`;
	}

	return undefined;
}

function checkDryRunDeterministic(state: RuntimeState, config: AgentReviewConfig, call: {toolName: string; input: unknown; cwd: string}): string | undefined {
	return checkDryRunFloor(config, call) ?? checkDryRunRules(state, config, call);
}

async function runDryRunReview(
	state: RuntimeState,
	context: ExtensionCommandContext,
	config: AgentReviewConfig,
	toolName: string,
	input: unknown,
): Promise<void> {
	const call = {toolName, input, cwd: context.cwd};
	const deterministic = checkDryRunDeterministic(state, config, call);
	if (deterministic !== undefined) {
		context.ui.notify(deterministic, deterministic.includes('allowed') ? 'info' : 'warning');
		return;
	}

	const review = await reviewToolCall(context, config, call);
	if (!review.ok) {
		context.ui.notify(`Failed: ${toolName}\n\n${review.error}\n\nCost: ${formatCost(review.cost)}`, 'error');
		return;
	}

	const alternative = review.value.saferAlternative === undefined ? '' : `\n\nAlternative: ${review.value.saferAlternative}`;
	const costLine = `\n\nCost: ${formatCost(review.cost)}`;

	if (review.value.decision === 'allow') {
		context.ui.notify(`Allowed: ${toolName}\n\n${review.value.rationale}${costLine}`, 'info');
		return;
	}

	if (review.value.decision === 'ask') {
		context.ui.notify(`Would ask user: ${toolName}\n\n${review.value.rationale}${alternative}${costLine}`, 'warning');
		return;
	}

	context.ui.notify(`Denied: ${toolName}\n\n${review.value.rationale}${alternative}${costLine}`, 'warning');
}

async function handleTest(state: RuntimeState, context: ExtensionCommandContext, config: EffectiveConfigResult, raw: string): Promise<void> {
	if (!config.ok) {
		context.ui.notify(`Agent Review config error: ${config.error}`, 'error');
		return;
	}

	const firstSpace = raw.indexOf(' ');
	if (firstSpace === -1) {
		context.ui.notify('Usage: /agent-review test <tool-name> <json-args>', 'error');
		return;
	}

	const toolName = raw.slice(0, firstSpace);
	let input: unknown;
	try {
		input = JSON.parse(raw.slice(firstSpace + 1));
	} catch (error: unknown) {
		context.ui.notify(`Agent Review: invalid JSON args: ${errorMessage(error)}`, 'error');
		return;
	}

	await runDryRunReview(state, context, config.value, toolName, input);
}

function appendLastReviews(lines: string[], state: RuntimeState): void {
	const {lastInputReview, lastOutputReview} = state;
	if (lastInputReview !== undefined) {
		lines.push(
			'',
			'Last input review:',
			`Tool: ${lastInputReview.toolName}`,
			`Verdict: ${lastInputReview.verdict}`,
			`Reasoning: ${lastInputReview.rationale}`,
		);
		if (lastInputReview.saferAlternative !== undefined) {
			lines.push(`Alternative: ${lastInputReview.saferAlternative}`);
		}

		lines.push(`Cost: ${formatCost(lastInputReview.cost)}`);
	}

	if (lastOutputReview !== undefined) {
		const categories = lastOutputReview.categories.length > 0 ? ` [${lastOutputReview.categories.join(', ')}]` : '';
		lines.push(
			'',
			'Last output review:',
			`Tool: ${lastOutputReview.toolName}`,
			`Verdict: ${lastOutputReview.containsSensitive ? `blocked${categories}` : 'cleared'}`,
			`Chunks: ${String(lastOutputReview.chunksReviewed)}`,
			`Reasoning: ${lastOutputReview.rationale}`,
			`Cost: ${formatCost(lastOutputReview.cost)}`,
		);
	}
}

function renderStatus(state: RuntimeState, config: EffectiveConfigResult): string {
	const snapshot = state.tracker.snapshot();
	const rules = state.allowlist.list();
	const lines = [
		'Agent Review',
		'',
		`Global config: ${config.ok ? config.sources.globalPath : getGlobalConfigPath()}`,
		`Valid: ${String(config.ok)}`,
		`Enabled for session: ${String(state.isReviewEnabled)}`,
	];

	if (config.ok) {
		const {review, reviewer, policy} = config.value;
		lines.push(
			`Project config: ${config.sources.isProjectLoaded && config.sources.projectPath !== undefined ? config.sources.projectPath : '(none / untrusted)'}`,
			`Review inputs: ${String(review.input)}`,
			`Output DLP mode: ${review.outputMode}`,
			`Danger floor: ${String(policy.builtinDenyFloor)}`,
			`Reviewer: ${reviewer.provider}/${reviewer.model}${reviewer.fallbacks.length > 0 ? ` (fallbacks: ${reviewer.fallbacks.join(', ')})` : ''}`,
			`Toggle shortcut: ${review.toggleShortcut === '' ? '(disabled)' : review.toggleShortcut}`,
			`Audit log: ${review.audit ? getAuditDir() : 'off'}`,
		);
	} else {
		lines.push(`Error: ${config.error}`);
	}

	lines.push(
		'',
		`Session rules: ${String(rules.length)}${rules.length > 0 ? ` (${rules.map(rule => rule.label).join(', ')})` : ''}`,
		`Circuit breaker: ${snapshot.tripped ? 'tripped' : 'ok'}`,
		`Consecutive denials: ${String(snapshot.consecutiveDenials)}`,
		`Rolling denials: ${String(snapshot.rollingDenials)}`,
		`Tally: allowed ${String(state.tally.allowed)}, asked ${String(state.tally.asked)}, blocked ${String(state.tally.blocked)}`,
		`Session cost: ${formatCost(state.sessionCost)}`,
	);

	appendLastReviews(lines, state);
	return lines.join('\n');
}

async function handleInputArg(context: ExtensionCommandContext, arg: string): Promise<void> {
	if (arg !== 'on' && arg !== 'off') {
		context.ui.notify('Usage: /agent-review input on|off', 'error');
		return;
	}

	await applyScope(context, {input: arg === 'on'});
}

async function runSessionCommand(state: RuntimeState, context: ExtensionCommandContext, trimmed: string): Promise<boolean> {
	if (trimmed === 'on' || trimmed === 'off') {
		handleToggle(state, context, trimmed === 'on');
		return true;
	}

	if (trimmed === 'rules' || trimmed.startsWith('rules ')) {
		await handleRules(state, context, trimmed.slice('rules'.length).trim());
		return true;
	}

	if (trimmed === 'input' || trimmed.startsWith('input ')) {
		await handleInputArg(context, trimmed.slice('input'.length).trim());
		return true;
	}

	if (trimmed === 'output' || trimmed.startsWith('output ')) {
		await handleOutputArg(context, trimmed.slice('output'.length).trim());
		return true;
	}

	return false;
}

async function runConfigCommand(state: RuntimeState, context: ExtensionCommandContext, trimmed: string): Promise<void> {
	const config = await loadCurrentConfig(state, context);
	if (trimmed === 'setup') {
		await handleSetup(context, config);
	} else if (trimmed === 'config') {
		await handleConfigMenu(context, config);
	} else if (trimmed === 'model' || trimmed.startsWith('model ')) {
		await handleModel(context, config, trimmed.slice('model'.length).trim());
	} else if (trimmed.startsWith('test ')) {
		await handleTest(state, context, config, trimmed.slice('test '.length));
	} else if (trimmed === '' || trimmed === 'status') {
		context.ui.notify(renderStatus(state, config), config.ok ? 'info' : 'error');
	} else {
		context.ui.notify(usage, 'error');
	}
}

export function createAgentReviewCommand(state: RuntimeState): Omit<RegisteredCommand, 'name' | 'sourceInfo'> {
	return {
		description: 'Inspect or configure Agent Review permission autopilot & output DLP.',
		async handler(commandArguments, context) {
			const trimmed = commandArguments.trim();
			if (!(await runSessionCommand(state, context, trimmed))) {
				await runConfigCommand(state, context, trimmed);
			}
		},
	};
}
