import {stringify} from 'safe-stable-stringify';

export type TruncatedText = {
	text: string;
	truncated: boolean;
};

export type SerializedToolCall = {
	toolName: string;
	cwd: string;
	argumentsJson: string;
	wasTruncated: boolean;
};

const fenceTagPattern = /<\/?\s*(?<tag>untrusted_(?:transcript|tool_call|tool_output))\b[^>]*>/giv;
const defaultArgumentLimit = 24_000;

export function neutralizeFences(text: string): string {
	return text.replaceAll(fenceTagPattern, (_match, tag: string) => `[${tag.toLowerCase()}]`);
}

export function truncateMiddle(text: string, maxChars: number): TruncatedText {
	if (text.length <= maxChars) {
		return {text, truncated: false};
	}

	const headLength = Math.floor(maxChars * 0.6);
	const tailLength = maxChars - headLength;
	const omitted = text.length - headLength - tailLength;
	const marker = `\n[... truncated ${String(omitted)} middle characters ...]\n`;
	return {
		text: `${text.slice(0, headLength)}${marker}${text.slice(text.length - tailLength)}`,
		truncated: true,
	};
}

export function keepTail(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}

	const omitted = text.length - maxChars;
	return `[... omitted ${String(omitted)} earlier characters ...]\n${text.slice(text.length - maxChars)}`;
}

export function chunkText(text: string, chunkSize: number, overlap: number): string[] {
	if (chunkSize <= 0 || overlap < 0 || overlap >= chunkSize) {
		throw new RangeError('chunkSize must be positive and overlap must be in [0, chunkSize).');
	}

	if (text.length <= chunkSize) {
		return [text];
	}

	const step = chunkSize - overlap;
	const chunks: string[] = [];
	let start = 0;

	while (start < text.length) {
		const end = Math.min(start + chunkSize, text.length);
		chunks.push(text.slice(start, end));
		if (end === text.length) {
			break;
		}

		start += step;
	}

	return chunks;
}

export function serializeToolCallForReview(call: {toolName: string; input: unknown; cwd: string}, maxChars = defaultArgumentLimit): SerializedToolCall {
	const raw = stringify(call.input) ?? 'null';
	const truncated = truncateMiddle(raw, maxChars);
	return {
		toolName: call.toolName,
		cwd: call.cwd,
		argumentsJson: neutralizeFences(truncated.text),
		wasTruncated: truncated.truncated,
	};
}
