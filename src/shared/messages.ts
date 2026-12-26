import type {ImageContent} from '@earendil-works/pi-ai';
import {stringify} from 'safe-stable-stringify';
import {isRecord} from './guards.ts';

export type MessageLike = {
	role?: unknown;
	toolName?: unknown;
	content?: unknown;
	customType?: unknown;
};

export type TextPartLike = {
	type: string;
	text?: string;
};

export type ExtractedToolOutput = {
	text: string;
	images: ImageContent[];
};

export function unwrapMessage(entry: unknown): MessageLike {
	if (!isRecord(entry)) {
		return {};
	}

	if (entry.type === 'message' && isRecord(entry.message)) {
		return {
			role: entry.message.role,
			toolName: entry.message.toolName,
			content: entry.message.content,
			customType: entry.message.customType,
		};
	}

	return {
		role: entry.role,
		toolName: entry.toolName,
		content: entry.content,
		customType: entry.customType,
	};
}

export function joinTextParts(parts: readonly TextPartLike[]): string {
	return parts
		.filter((part): part is {type: 'text'; text: string} => part.type === 'text' && typeof part.text === 'string')
		.map(part => part.text)
		.join('\n');
}

export function extractMessageText(content: unknown, options: {includeToolCalls?: boolean} = {}): string {
	if (typeof content === 'string') {
		return content;
	}

	if (!Array.isArray(content)) {
		return '';
	}

	return content
		.map(part => extractPartText(part, options.includeToolCalls === true))
		.filter(text => text !== '')
		.join('\n');
}

function extractPartText(part: unknown, includeToolCalls: boolean): string {
	if (!isRecord(part)) {
		return '';
	}

	if (part.type === 'text' && typeof part.text === 'string') {
		return part.text;
	}

	if (includeToolCalls && part.type === 'toolCall') {
		return `[tool call] ${safeSerialize(part, 'toolCall')}`;
	}

	return '';
}

function safeSerialize(value: unknown, label: string): string {
	try {
		return stringify(value) ?? 'null';
	} catch {
		return `[unserializable ${label} part]`;
	}
}

function isImagePart(part: unknown): part is ImageContent {
	return isRecord(part)
		&& part.type === 'image'
		&& typeof part.data === 'string'
		&& typeof part.mimeType === 'string';
}

export function extractToolOutput(content: readonly unknown[], structuredContent?: unknown): ExtractedToolOutput {
	const segments: string[] = [];
	const images: ImageContent[] = [];

	for (const part of content) {
		if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
			segments.push(part.text);
		} else if (isImagePart(part)) {
			images.push(part);
		} else {
			const typeLabel = isRecord(part) && typeof part.type === 'string' ? part.type : 'unknown';
			segments.push(safeSerialize(part, typeLabel));
		}
	}

	if (structuredContent !== undefined) {
		segments.push(`[structuredContent]\n${safeSerialize(structuredContent, 'structuredContent')}`);
	}

	return {text: segments.join('\n'), images};
}
