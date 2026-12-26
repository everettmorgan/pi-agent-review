import type {Api, Model} from '@earendil-works/pi-ai';
import {
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {defaultConfig, type AgentReviewConfig} from '../src/config.ts';
import type {ReviewerContext} from '../src/review/model-call.ts';
import {outputChunkOverlap, outputChunkSize, reviewToolOutput} from '../src/review/output-reviewer.ts';

const {completeMock} = vi.hoisted(() => ({completeMock: vi.fn()}));

vi.mock('@earendil-works/pi-ai/compat', () => ({
	complete: completeMock,
}));

function makeModel(inputTypes: string[] = ['text']): Model<Api> {
	return {
		id: 'test-model',
		name: 'Test Model',
		provider: 'anthropic',
		api: 'anthropic-messages',
		input: inputTypes,
		cost: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
		},
		contextWindow: 100_000,
		maxTokens: 4096,
	} as unknown as Model<Api>;
}

function makeContext(overrides: Partial<ReviewerContext> = {}, inputTypes: string[] = ['text']): ReviewerContext {
	const model = makeModel(inputTypes);
	return {
		model,
		modelRegistry: {
			getApiKeyAndHeaders: vi.fn().mockResolvedValue({ok: true, apiKey: 'k'}),
			find: vi.fn().mockReturnValue(model),
		},
		...overrides,
	};
}

describe('reviewToolOutput', () => {
	beforeEach(() => {
		completeMock.mockReset();
	});

	it('skips LLM call for truly empty output', async () => {
		const result = await reviewToolOutput(makeContext(), defaultConfig, {
			toolName: 'bash',
			content: [{type: 'text', text: ' '.repeat(3)}],
			isError: false,
		});
		expect(result).toEqual({
			ok: true,
			value: {containsSensitive: false, rationale: 'Empty output.', categories: []},
			cost: 0,
			chunksReviewed: 0,
		});
		expect(completeMock).not.toHaveBeenCalled();
	});

	it('reviews isError output and structuredContent, supporting JSON text fallback', async () => {
		completeMock.mockResolvedValue({
			stopReason: 'stop',
			content: [{type: 'text', text: '{"containsSensitive":true,"rationale":"Found token in stderr","categories":["token"]}'}],
			usage: {cost: {total: 0.002}},
		});

		const result = await reviewToolOutput(makeContext(), defaultConfig, {
			toolName: 'bash',
			content: [{type: 'text', text: 'Error: auth failed'}],
			structuredContent: {token: 'sk-live-12345'},
			isError: true,
		});

		expect(result).toEqual({
			ok: true,
			value: {containsSensitive: true, rationale: 'Found token in stderr', categories: ['token']},
			cost: 0.002,
			chunksReviewed: 1,
		});
		const prompt = (completeMock.mock.calls[0]?.[1] as {messages: Array<{content: Array<{text: string}>}>}).messages[0]?.content[0]?.text ?? '';
		expect(prompt).toContain('error output');
		expect(prompt).toContain('[structuredContent]');
	});

	it('passes images directly to vision-capable reviewers and describes them for text-only reviewers', async () => {
		completeMock.mockResolvedValue({
			stopReason: 'toolUse',
			content: [{type: 'toolCall', name: 'submit_output_review', arguments: {containsSensitive: false, rationale: 'Clean.'}}],
			usage: {cost: {total: 0.001}},
		});

		await reviewToolOutput(makeContext({}, ['text', 'image']), defaultConfig, {
			toolName: 'read',
			content: [{type: 'image', data: 'QUJD', mimeType: 'image/png'}],
			isError: false,
		});
		const visionContent = (completeMock.mock.calls[0]?.[1] as {messages: Array<{content: Array<{type: string}>}>}).messages[0]?.content ?? [];
		expect(visionContent.some(part => part.type === 'image')).toBe(true);

		completeMock.mockClear();
		await reviewToolOutput(makeContext({}, ['text']), defaultConfig, {
			toolName: 'read',
			content: [{type: 'image', data: 'QUJD', mimeType: 'image/png'}],
			isError: false,
		});
		const textContent = (completeMock.mock.calls[0]?.[1] as {messages: Array<{content: Array<{type: string; text?: string}>}>}).messages[0]?.content ?? [];
		expect(textContent.some(part => part.type === 'image')).toBe(false);
		expect(textContent[0]?.text).toContain('image attachment(s) present (image/png)');
	});

	it('scans overlapping chunks and detects a secret straddling the boundary while aborting remaining chunks', async () => {
		const secret = 'SECRET_BOUNDARY_KEY_999';
		const boundaryStart = outputChunkSize - 10;
		const text = `${'a'.repeat(boundaryStart)}${secret}${'b'.repeat(outputChunkSize * 2)}`;

		completeMock.mockImplementation(async (_model, contextArg: {messages: Array<{content: Array<{text: string}>}>}) => {
			const body = contextArg.messages[0]?.content[0]?.text ?? '';
			const hasLeak = body.includes(secret);
			return {
				stopReason: 'toolUse',
				content: [{
					type: 'toolCall',
					name: 'submit_output_review',
					arguments: hasLeak
						? {containsSensitive: true, rationale: 'Boundary secret leaked.', categories: ['api-key']}
						: {containsSensitive: false, rationale: 'Clean chunk.'},
				}],
				usage: {cost: {total: 0.001}},
			};
		});

		const result = await reviewToolOutput(makeContext(), defaultConfig, {
			toolName: 'read',
			content: [{type: 'text', text}],
			isError: false,
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.value.containsSensitive).toBe(true);
			expect(result.value.categories).toEqual(['api-key']);
		}

		expect(outputChunkOverlap).toBe(500);
	});

	it('fails closed when chunk count exceeds maxOutputChunks', async () => {
		const config: AgentReviewConfig = {
			...defaultConfig,
			review: {...defaultConfig.review, maxOutputChunks: 2},
		};
		const oversized = 'z'.repeat(outputChunkSize * 3);

		const result = await reviewToolOutput(makeContext(), config, {
			toolName: 'bash',
			content: [{type: 'text', text: oversized}],
			isError: false,
		});

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain('maximum reviewable size');
		}

		expect(completeMock).not.toHaveBeenCalled();
	});

	it('returns aborted when parent signal aborts during review', async () => {
		const controller = new AbortController();
		controller.abort();
		completeMock.mockResolvedValue({stopReason: 'aborted', content: []});

		const result = await reviewToolOutput(makeContext({signal: controller.signal}), defaultConfig, {
			toolName: 'bash',
			content: [{type: 'text', text: 'hello'}],
			isError: false,
		});

		expect(result).toMatchObject({ok: false, aborted: true});
	});
});
