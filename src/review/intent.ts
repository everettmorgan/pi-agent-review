import {extractMessageText, unwrapMessage} from '../shared/messages.ts';
import {neutralizeFences, truncateMiddle} from './payload.ts';

export type TrustedIntent = {
	initialUserMessage?: string;
	recentUserMessages: string[];
	structuredUserAnswers: string[];
};

export type TrustedIntentOptions = {
	maxRecent?: number;
	maxCharsPerItem?: number;
};

type IntentEntry = {
	kind: 'user' | 'answer';
	text: string;
};

const defaultMaxRecent = 7;
const defaultMaxCharsPerItem = 1500;

function cleanIntentText(text: string, maxChars: number): string {
	return neutralizeFences(truncateMiddle(text.trim(), maxChars).text);
}

function collectIntentEntries(branch: readonly unknown[], maxChars: number): IntentEntry[] {
	const entries: IntentEntry[] = [];
	for (const item of branch) {
		const message = unwrapMessage(item);
		const text = extractMessageText(message.content);
		if (text.trim() === '') {
			continue;
		}

		if (message.role === 'user') {
			entries.push({kind: 'user', text: cleanIntentText(text, maxChars)});
		} else if (message.role === 'toolResult' && message.toolName === 'ask_user_question') {
			entries.push({kind: 'answer', text: cleanIntentText(text, maxChars)});
		}
	}

	return entries;
}

export function buildTrustedIntent(branch: readonly unknown[], options: TrustedIntentOptions = {}): TrustedIntent {
	const maxRecent = options.maxRecent ?? defaultMaxRecent;
	const maxChars = options.maxCharsPerItem ?? defaultMaxCharsPerItem;
	const entries = collectIntentEntries(branch, maxChars);

	const recentStart = Math.max(0, entries.length - maxRecent);
	const firstUserIndex = entries.findIndex(entry => entry.kind === 'user');
	const initialUserMessage = firstUserIndex !== -1 && firstUserIndex < recentStart
		? entries[firstUserIndex]?.text
		: undefined;

	const recentUserMessages: string[] = [];
	const structuredUserAnswers: string[] = [];
	for (const entry of entries.slice(recentStart)) {
		if (entry.kind === 'user') {
			recentUserMessages.push(entry.text);
		} else {
			structuredUserAnswers.push(entry.text);
		}
	}

	return {
		...((initialUserMessage !== undefined) && {initialUserMessage}),
		recentUserMessages,
		structuredUserAnswers,
	};
}

export function formatTrustedIntent(intent: TrustedIntent): string {
	const sections: string[] = [];

	if (intent.initialUserMessage !== undefined) {
		sections.push(`Initial user request:\n- ${intent.initialUserMessage}`);
	}

	if (intent.recentUserMessages.length > 0) {
		sections.push(`Recent direct user messages:\n${intent.recentUserMessages.map(message => `- ${message}`).join('\n')}`);
	}

	if (intent.structuredUserAnswers.length > 0) {
		sections.push(`Structured user answers:\n${intent.structuredUserAnswers.map(answer => `- ${answer}`).join('\n')}`);
	}

	return sections.length === 0 ? 'No recent trusted user intent was found.' : sections.join('\n\n');
}
