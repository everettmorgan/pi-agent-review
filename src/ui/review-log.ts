import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Text} from '@earendil-works/pi-tui';
import {formatCost} from '../review/model-call.ts';
import type {RuntimeState} from '../runtime-state.ts';
import {isRecord} from '../shared/guards.ts';

export const reviewLogEntryType = 'agent-review-log';

export type ReviewLogEntry = {
	summary: string;
	detail: string;
};

export type ReviewLogInput = ReviewLogEntry & {
	kind: 'info' | 'block';
};

export type StatusContext = {
	hasUI: boolean;
	ui: {
		setStatus(key: string, text: string | undefined): void;
		notify(message: string, type?: 'info' | 'warning' | 'error'): void;
	};
};

type EntryRendererFn = (
	entry: {data?: unknown},
	options: {expanded: boolean},
	theme: {fg(role: string, text: string): string},
) => Text;

type EntryRendererHost = {
	registerEntryRenderer?: (customType: string, renderer: EntryRendererFn) => void;
};

const statusKey = 'agent-review';

function getEntryRendererHost(pi: ExtensionAPI): ((customType: string, renderer: EntryRendererFn) => void) | undefined {
	const candidate = pi as unknown as EntryRendererHost;
	return typeof candidate.registerEntryRenderer === 'function'
		? candidate.registerEntryRenderer.bind(candidate)
		: undefined;
}

function isReviewLogData(data: unknown): data is ReviewLogEntry {
	return isRecord(data) && typeof data.summary === 'string' && typeof data.detail === 'string';
}

function renderEntryText(data: ReviewLogEntry | undefined, expanded: boolean): string {
	if (data === undefined) {
		return '';
	}

	return expanded ? data.detail : `Agent Review: ${data.summary} (ctrl+o for details)`;
}

export function registerReviewLog(pi: ExtensionAPI): void {
	const registerEntry = getEntryRendererHost(pi);
	if (registerEntry === undefined) {
		return;
	}

	registerEntry(reviewLogEntryType, (entry, options, theme) => {
		const data = isReviewLogData(entry.data) ? entry.data : undefined;
		return new Text(theme.fg('muted', renderEntryText(data, options.expanded)));
	});
}

// Always persist via appendEntry rather than sendMessage: in pi 0.80.x,
// sendMessage ignores triggerTurn: false while streaming and steers the agent,
// which can re-wake the loop right after context.abort().
export function recordReviewLog(pi: ExtensionAPI, context: StatusContext, entry: ReviewLogInput): void {
	pi.appendEntry<ReviewLogEntry>(reviewLogEntryType, {
		summary: entry.summary,
		detail: entry.detail,
	});

	if (getEntryRendererHost(pi) === undefined && entry.kind === 'block' && context.hasUI) {
		context.ui.notify(`Agent Review: ${entry.summary}`, 'warning');
	}
}

function formatStatusText(state: RuntimeState): string {
	if (!state.isReviewEnabled) {
		return 'review off';
	}

	const {allowed, asked, blocked} = state.tally;
	if (allowed === 0 && asked === 0 && blocked === 0) {
		return 'review on';
	}

	const parts = [`✓${String(allowed)}`];
	if (asked > 0) {
		parts.push(`?${String(asked)}`);
	}

	parts.push(`✗${String(blocked)}`, formatCost(state.sessionCost));
	return `review ${parts.join(' ')}`;
}

export function updateStatusBar(context: StatusContext, state: RuntimeState): void {
	if (context.hasUI) {
		context.ui.setStatus(statusKey, formatStatusText(state));
	}
}
