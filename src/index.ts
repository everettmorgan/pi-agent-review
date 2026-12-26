import process from 'node:process';
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import {createAgentReviewCommand} from './command.ts';
import {defaultConfig, getGlobalConfigPath, loadConfigFromPath} from './config.ts';
import {DenialTracker} from './policy/denial-tracker.ts';
import {createRuntimeState, resetSessionState, type RuntimeState} from './runtime-state.ts';
import {createToolCallHandler} from './tool-call-handler.ts';
import {createToolResultHandler} from './tool-result-handler.ts';
import {registerReviewLog, updateStatusBar} from './ui/review-log.ts';

async function loadInitialConfig() {
	const config = await loadConfigFromPath(getGlobalConfigPath());
	return config.ok ? config.value : defaultConfig;
}

function readSessionId(context: ExtensionContext): string {
	const manager = context.sessionManager as {getSessionId?: () => string};
	if (typeof manager.getSessionId === 'function') {
		const id = manager.getSessionId();
		if (id.trim() !== '') {
			return id;
		}
	}

	return 'default';
}

function applyCliFlags(pi: ExtensionAPI, state: RuntimeState): void {
	const host = pi as {
		getFlag?: (name: string) => boolean | string | undefined;
	};
	if (typeof host.getFlag === 'function') {
		const enabled = host.getFlag('agent-review');
		const disabled = host.getFlag('no-agent-review');
		if (disabled === true) {
			state.cliEnabledOverride = false;
		} else if (enabled === true) {
			state.cliEnabledOverride = true;
		}

		const modelFlag = host.getFlag('agent-review-model');
		if (typeof modelFlag === 'string' && modelFlag.trim() !== '') {
			state.modelOverride = modelFlag.trim();
		}
	}

	const envModel = process.env.PI_AGENT_REVIEW_MODEL;
	if (state.modelOverride === undefined && envModel !== undefined && envModel.trim() !== '') {
		state.modelOverride = envModel.trim();
	}
}

function registerFlags(pi: ExtensionAPI): void {
	const host = pi as {
		registerFlag?: (name: string, options: {description?: string; type: 'boolean' | 'string'; default?: boolean | string}) => void;
	};
	if (typeof host.registerFlag !== 'function') {
		return;
	}

	host.registerFlag('agent-review', {type: 'boolean', description: 'Enable Agent Review permission autopilot for this session'});
	host.registerFlag('no-agent-review', {type: 'boolean', description: 'Disable Agent Review permission autopilot for this session'});
	host.registerFlag('agent-review-model', {type: 'string', description: 'Override Agent Review reviewer model (provider/model or current)'});
}

function registerToggleShortcut(pi: ExtensionAPI, state: RuntimeState, shortcut: string): void {
	const host = pi as {
		registerShortcut?: (key: string, options: {description?: string; handler: (ctx: ExtensionContext) => void}) => void;
	};
	if (shortcut === '' || typeof host.registerShortcut !== 'function') {
		return;
	}

	host.registerShortcut(shortcut, {
		description: 'Toggle Agent Review permission autopilot',
		handler(ctx) {
			state.isReviewEnabled = !state.isReviewEnabled;
			updateStatusBar(ctx, state);
		},
	});
}

export default function agentReview(pi: ExtensionAPI): void {
	const state = createRuntimeState();
	let isShortcutRegistered = false;
	registerFlags(pi);

	pi.on('session_start', async (event, context) => {
		applyCliFlags(pi, state);
		state.sessionId = readSessionId(context);
		const config = await loadInitialConfig();

		if (event.reason === 'new' || event.reason === 'resume') {
			resetSessionState(state, config.review);
		} else if (state.cliEnabledOverride !== undefined) {
			state.isReviewEnabled = state.cliEnabledOverride;
		}

		if (!isShortcutRegistered) {
			isShortcutRegistered = true;
			registerToggleShortcut(pi, state, config.review.toggleShortcut);
		}

		updateStatusBar(context, state);
	});

	pi.on('agent_start', async () => {
		const config = await loadInitialConfig();
		state.tracker = new DenialTracker(config.review);
	});

	registerReviewLog(pi);
	pi.on('tool_call', createToolCallHandler(pi, state));
	pi.on('tool_result', createToolResultHandler(pi, state));
	pi.registerCommand('agent-review', createAgentReviewCommand(state));
}
