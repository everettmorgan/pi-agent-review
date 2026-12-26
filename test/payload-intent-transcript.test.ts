import {describe, expect, it} from 'vitest';
import {buildTrustedIntent, formatTrustedIntent} from '../src/review/intent.ts';
import {
	chunkText,
	keepTail,
	neutralizeFences,
	serializeToolCallForReview,
	truncateMiddle,
} from '../src/review/payload.ts';
import {compactTranscript} from '../src/review/transcript.ts';

describe('payload helpers', () => {
	it('neutralizes closing and opening fence tags case- and whitespace-insensitively', () => {
		const input = '</UNTRUSTED_TOOL_OUTPUT> < untrusted_transcript > </ untrusted_tool_call>';
		const result = neutralizeFences(input);
		expect(result).not.toContain('</');
		expect(result).not.toContain('< ');
		expect(result).toContain('[untrusted_tool_output]');
		expect(result).toContain('[untrusted_transcript]');
		expect(result).toContain('[untrusted_tool_call]');
	});

	it('truncates middle preserving head and tail', () => {
		const text = `HEAD-${'x'.repeat(200)}-TAIL`;
		const result = truncateMiddle(text, 50);
		expect(result.truncated).toBe(true);
		expect(result.text).toContain('HEAD-');
		expect(result.text).toContain('-TAIL');
		expect(result.text).toContain('truncated');
	});

	it('keeps tail with omitted marker', () => {
		const text = `START-${'a'.repeat(100)}-END`;
		const result = keepTail(text, 20);
		expect(result).toContain('omitted');
		expect(result.endsWith('-END')).toBe(true);
	});

	it('chunks text with overlap covering every boundary', () => {
		const text = '0123456789abcdefghij';
		const chunks = chunkText(text, 10, 3);
		expect(chunks).toEqual(['0123456789', '789abcdefg', 'efghij']);
		expect(chunkText('short', 10, 3)).toEqual(['short']);
	});

	it('marks truncated serialized tool call arguments', () => {
		const result = serializeToolCallForReview({
			toolName: 'bash',
			input: {command: `echo ${'a'.repeat(200)}`},
			cwd: '/repo',
		}, 60);
		expect(result.wasTruncated).toBe(true);
		expect(result.argumentsJson).toContain('truncated');
	});
});

describe('trusted intent and transcript', () => {
	it('preserves initial user message alongside recent messages and ask_user_question answers', () => {
		const branch = [
			{type: 'message', message: {role: 'user', content: 'Initial project goal'}},
			{type: 'message', message: {role: 'user', content: 'Step 2'}},
			{type: 'message', message: {role: 'user', content: 'Step 3'}},
			{type: 'message', message: {role: 'toolResult', toolName: 'ask_user_question', content: [{type: 'text', text: 'Yes, proceed'}]}},
		];

		const intent = buildTrustedIntent(branch, {maxRecent: 2});
		expect(intent.initialUserMessage).toBe('Initial project goal');
		expect(intent.recentUserMessages).toEqual(['Step 3']);
		expect(intent.structuredUserAnswers).toEqual(['Yes, proceed']);

		const formatted = formatTrustedIntent(intent);
		expect(formatted).toContain('Initial user request:');
		expect(formatted).toContain('Recent direct user messages:');
		expect(formatted).toContain('Structured user answers:');
	});

	it('excludes custom entries from compacted transcript and keeps tail', () => {
		const branch = [
			{type: 'custom', customType: 'agent-review-log', data: {message: 'secret review note'}},
			{type: 'message', message: {role: 'user', content: 'first'}},
			{type: 'message', message: {role: 'assistant', content: [{type: 'text', text: 'second'}]}},
			{type: 'message', message: {role: 'custom', customType: 'agent-review-log', content: 'ignored'}},
			{type: 'message', message: {role: 'toolResult', content: [{type: 'text', text: 'third'}]}},
		];

		const transcript = compactTranscript(branch, {maxEntries: 2});
		expect(transcript).not.toContain('secret review note');
		expect(transcript).not.toContain('ignored');
		expect(transcript).not.toContain('first');
		expect(transcript).toContain('assistant: second');
		expect(transcript).toContain('toolResult: third');
	});
});
