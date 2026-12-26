import {extractMessageText, unwrapMessage} from '../shared/messages.ts';
import {keepTail, neutralizeFences} from './payload.ts';

export type TranscriptOptions = {
	maxEntries?: number;
	maxChars?: number;
};

const defaultMaxEntries = 30;
const defaultMaxChars = 20_000;

function formatEntry(entry: unknown): string | undefined {
	const message = unwrapMessage(entry);
	if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'toolResult') {
		return undefined;
	}

	const text = extractMessageText(message.content, {includeToolCalls: true});
	if (text.trim() === '') {
		return undefined;
	}

	return `${message.role}: ${text}`;
}

export function compactTranscript(branch: readonly unknown[], options: TranscriptOptions = {}): string {
	const maxEntries = options.maxEntries ?? defaultMaxEntries;
	const maxChars = options.maxChars ?? defaultMaxChars;

	const lines = branch
		.map(entry => formatEntry(entry))
		.filter((line): line is string => line !== undefined)
		.slice(-maxEntries);

	return neutralizeFences(keepTail(lines.join('\n\n'), maxChars));
}
