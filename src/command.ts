import type {ExtensionCommandContext, RegisteredCommand} from '@earendil-works/pi-coding-agent';
import {
	configPath,
	loadConfigFromPath,
	setReviewerModel,
	setReviewScope,
	type AgentReviewConfig,
	type ConfigResult,
} from './config.ts';
import {isSafeLocalRead} from './policy/safe-read.ts';
import {checkSecretGate} from './policy/secret-gate.ts';
import {reviewToolCall} from './review/input-reviewer.ts';
import {formatCost} from './review/model-call.ts';
import type {RuntimeState} from './runtime-state.ts';
import {errorMessage} from './shared/guards.ts';
import {openConfigMenu, openModelPicker} from './ui/pickers.ts';
import {updateStatusBar} from './ui/review-log.ts';

const usage = 'Usage: /agent-review status | on | off | config | input on|off | output on|off | model [current|provider/model] | rules [clear] | test <tool-name> <json-args>';

function handleToggle(state: RuntimeState, context: ExtensionCommandContext, isEnabled: boolean): void {
	state.isReviewEnabled = isEnabled;
	updateStatusBar(context, state);
	context.ui.notify(`Agent Review ${isEnabled ? 'enabled' : 'disabled'} for this session.`, 'info');
}

function handleRules(state: RuntimeState, context: ExtensionCommandContext, subargument: string): void {
	if (subargument === 'clear') {
		state.allowlist.clear();
		context.ui.notify('Cleared all session allowlist rules.', 'info');
		return;
	}

	if (subargument !== '') {
		context.ui.notify('Usage: /agent-review rules [clear]', 'error');
		return;
	}

	const rules = state.allowlist.list();
	if (rules.length === 0) {
		context.ui.notify('No active session allowlist rules.', 'info');
		return;
	}

	context.ui.notify(`Session allowlist rules:\n${rules.map(rule => `- ${rule.label}`).join('\n')}`, 'info');
}

async function applyScope(context: ExtensionCommandContext, scope: {input?: boolean; output?: boolean}): Promise<void> {
	const result = await setReviewScope(configPath, scope);
	if (result.ok) {
		context.ui.notify(`Review inputs: ${String(result.value.review.input)}, review outputs: ${String(result.value.review.output)}.`, 'info');
	} else {
		context.ui.notify(`Agent Review: ${result.error}`, 'error');
	}
}

async function handleScope(context: ExtensionCommandContext, stage: 'input' | 'output', argument: string): Promise<void> {
	if (argument !== 'on' && argument !== 'off') {
		context.ui.notify(`Usage: /agent-review ${stage} on|off`, 'error');
		return;
	}

	await applyScope(context, {[stage]: argument === 'on'});
}

async function handleConfigMenu(context: ExtensionCommandContext, config: ConfigResult): Promise<void> {
	if (!config.ok) {
		context.ui.notify(`Agent Review config error: ${config.error}`, 'error');
		return;
	}

	if (!context.hasUI) {
		context.ui.notify('Interactive UI unavailable; use /agent-review input|output on|off.', 'error');
		return;
	}

	const scope = await openConfigMenu(context, config.value);
	if (scope !== undefined) {
		await applyScope(context, scope);
	}
}

async function applyModelSpec(context: ExtensionCommandContext, spec: string): Promise<void> {
	const result = await setReviewerModel(configPath, spec);
	if (result.ok) {
		context.ui.notify(`Reviewer model set to ${result.value.reviewer.provider}/${result.value.reviewer.model}.`, 'info');
	} else {
		context.ui.notify(`Agent Review: ${result.error}`, 'error');
	}
}

async function handleModel(context: ExtensionCommandContext, config: ConfigResult, spec: string): Promise<void> {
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

async function runDryRunReview(
	state: RuntimeState,
	context: ExtensionCommandContext,
	config: AgentReviewConfig,
	toolName: string,
	input: unknown,
): Promise<void> {
	const call = {toolName, input, cwd: context.cwd};
	const gate = checkSecretGate(call);
	if (gate.action === 'deny') {
		context.ui.notify(`Hard-denied: ${toolName}\n\n${gate.reason}`, 'warning');
		return;
	}

	const rule = state.allowlist.matches(call);
	if (rule !== undefined) {
		context.ui.notify(`Session-allowed: ${toolName}\n\nMatched rule: ${rule.label}`, 'info');
		return;
	}

	if (isSafeLocalRead(call)) {
		context.ui.notify(`Fast-allowed: ${toolName}\n\nWorkspace-local read-only operation.`, 'info');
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

async function handleTest(state: RuntimeState, context: ExtensionCommandContext, config: ConfigResult, raw: string): Promise<void> {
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

function renderStatus(state: RuntimeState, config: ConfigResult): string {
	const snapshot = state.tracker.snapshot();
	const rules = state.allowlist.list();
	const lines = [
		'Agent Review',
		'',
		`Config: ${configPath}`,
		`Valid: ${String(config.ok)}`,
		`Enabled for session: ${String(state.isReviewEnabled)}`,
	];

	if (config.ok) {
		lines.push(
			`Review inputs: ${String(config.value.review.input)}`,
			`Review outputs: ${String(config.value.review.output)}`,
			`Reviewer: ${config.value.reviewer.provider}/${config.value.reviewer.model}`,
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

async function runSessionCommand(state: RuntimeState, context: ExtensionCommandContext, trimmed: string): Promise<boolean> {
	if (trimmed === 'on' || trimmed === 'off') {
		handleToggle(state, context, trimmed === 'on');
		return true;
	}

	if (trimmed === 'rules' || trimmed.startsWith('rules ')) {
		handleRules(state, context, trimmed.slice('rules'.length).trim());
		return true;
	}

	if (trimmed === 'input' || trimmed.startsWith('input ')) {
		await handleScope(context, 'input', trimmed.slice('input'.length).trim());
		return true;
	}

	if (trimmed === 'output' || trimmed.startsWith('output ')) {
		await handleScope(context, 'output', trimmed.slice('output'.length).trim());
		return true;
	}

	return false;
}

async function runConfigCommand(state: RuntimeState, context: ExtensionCommandContext, trimmed: string): Promise<void> {
	const config = await loadConfigFromPath(configPath);
	if (trimmed === 'config') {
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
		description: 'Inspect or configure Agent Review permission autopilot.',
		async handler(commandArguments, context) {
			const trimmed = commandArguments.trim();
			if (!(await runSessionCommand(state, context, trimmed))) {
				await runConfigCommand(state, context, trimmed);
			}
		},
	};
}
