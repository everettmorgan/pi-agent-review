import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {createAgentReviewCommand} from './command.ts';
import {configPath, defaultConfig, loadConfigFromPath} from './config.ts';
import {DenialTracker} from './policy/denial-tracker.ts';
import {createRuntimeState, resetSessionState} from './runtime-state.ts';
import {createToolCallHandler} from './tool-call-handler.ts';
import {createToolResultHandler} from './tool-result-handler.ts';
import {registerReviewLog, updateStatusBar} from './ui/review-log.ts';

async function loadLimits() {
	const config = await loadConfigFromPath(configPath);
	return (config.ok ? config.value : defaultConfig).review;
}

export default function agentReview(pi: ExtensionAPI): void {
	const state = createRuntimeState();

	pi.on('session_start', async (event, context) => {
		if (event.reason === 'new' || event.reason === 'resume') {
			resetSessionState(state, await loadLimits());
		}

		updateStatusBar(context, state);
	});

	pi.on('agent_start', async () => {
		state.tracker = new DenialTracker(await loadLimits());
	});

	registerReviewLog(pi);
	pi.on('tool_call', createToolCallHandler(pi, state));
	pi.on('tool_result', createToolResultHandler(pi, state));
	pi.registerCommand('agent-review', createAgentReviewCommand(state));
}
