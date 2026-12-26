import type {ExtensionAPI, ExtensionContext, ToolResultEvent} from '@earendil-works/pi-coding-agent';
import {
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import * as ConfigModule from '../src/config.ts';
import type * as OutputReviewer from '../src/review/output-reviewer.ts';
import {createRuntimeState} from '../src/runtime-state.ts';
import {createToolResultHandler} from '../src/tool-result-handler.ts';

const {reviewToolOutputMock, loadEffectiveConfigMock} = vi.hoisted(() => ({
	reviewToolOutputMock: vi.fn(),
	loadEffectiveConfigMock: vi.fn(),
}));

vi.mock('../src/review/output-reviewer.ts', async importOriginal => ({
	...(await importOriginal<typeof OutputReviewer>()),
	reviewToolOutput: reviewToolOutputMock,
}));

vi.mock('../src/config.ts', async importOriginal => ({
	...(await importOriginal<typeof ConfigModule>()),
	loadEffectiveConfig: loadEffectiveConfigMock,
}));

function makePi() {
	const sendMessage = vi.fn();
	const appendEntry = vi.fn();
	return {
		pi: {sendMessage, appendEntry} as unknown as ExtensionAPI,
		sendMessage,
		appendEntry,
	};
}

function makeContext() {
	const abort = vi.fn();
	const setStatus = vi.fn();
	const notify = vi.fn();
	return {
		context: {
			cwd: '/repo',
			// eslint-disable-next-line @typescript-eslint/naming-convention
			hasUI: true,
			abort,
			ui: {setStatus, notify},
		} as unknown as ExtensionContext,
		abort,
		setStatus,
		notify,
	};
}

function makeEvent(overrides: Record<string, unknown> = {}): ToolResultEvent {
	return {
		toolName: 'bash',
		content: [{type: 'text', text: 'output text'}],
		isError: false,
		details: {raw: 'secret'},
		...overrides,
	} as unknown as ToolResultEvent;
}

function effectiveWithMode(outputMode: ConfigModule.OutputMode) {
	return {
		ok: true as const,
		value: {
			...ConfigModule.defaultConfig,
			review: {...ConfigModule.defaultConfig.review, outputMode, output: outputMode !== 'off'},
		},
		sources: {globalPath: '/tmp/config.json', isProjectLoaded: false},
	};
}

describe('createToolResultHandler', () => {
	beforeEach(() => {
		reviewToolOutputMock.mockReset();
		loadEffectiveConfigMock.mockReset();
		loadEffectiveConfigMock.mockResolvedValue(effectiveWithMode('hybrid'));
	});

	it('in hybrid mode skips clean built-in text at 0ms/$0 and calls LLM for suspicious, images, or MCP tools', async () => {
		const state = createRuntimeState();
		const handler = createToolResultHandler(makePi().pi, state);

		expect(await handler(makeEvent(), makeContext().context)).toBeUndefined();
		expect(reviewToolOutputMock).not.toHaveBeenCalled();

		reviewToolOutputMock.mockResolvedValue({
			ok: true,
			value: {containsSensitive: false, rationale: 'False alarm.', categories: []},
			cost: 0.001,
			chunksReviewed: 1,
		});

		await handler(makeEvent({content: [{type: 'text', text: 'postgres://user:supersecret@db.internal/prod'}]}), makeContext().context);
		expect(reviewToolOutputMock).toHaveBeenCalledTimes(1);

		await handler(makeEvent({content: [{type: 'image', data: 'QUJD', mimeType: 'image/png'}]}), makeContext().context);
		expect(reviewToolOutputMock).toHaveBeenCalledTimes(2);

		await handler(makeEvent({toolName: 'mcp_fetch', content: [{type: 'text', text: 'hello'}]}), makeContext().context);
		expect(reviewToolOutputMock).toHaveBeenCalledTimes(3);
	});

	it('in deterministic mode blocks definite leaks at 0ms and skips suspicious/clean text', async () => {
		loadEffectiveConfigMock.mockResolvedValue(effectiveWithMode('deterministic'));
		const state = createRuntimeState();
		const {pi, appendEntry} = makePi();
		const {context, abort} = makeContext();
		const handler = createToolResultHandler(pi, state);

		expect(await handler(makeEvent({content: [{type: 'text', text: 'postgres://user:supersecret@db.internal/prod'}]}), context)).toBeUndefined();
		expect(reviewToolOutputMock).not.toHaveBeenCalled();

		const leaked = await handler(makeEvent({content: [{type: 'text', text: `token=ghp_${'A'.repeat(36)}`}]}), context);
		expect(leaked).toMatchObject({isError: true, details: {}});
		expect(leaked?.content[0]?.text).toContain('github-token');
		expect(abort).toHaveBeenCalledOnce();
		expect(appendEntry).toHaveBeenCalledOnce();
		expect(reviewToolOutputMock).not.toHaveBeenCalled();
	});

	it('in off mode skips all inspection', async () => {
		loadEffectiveConfigMock.mockResolvedValue(effectiveWithMode('off'));
		const handler = createToolResultHandler(makePi().pi, createRuntimeState());
		const leakedEvent = makeEvent({content: [{type: 'text', text: `ghp_${'A'.repeat(36)}`}]});
		expect(await handler(leakedEvent, makeContext().context)).toBeUndefined();
		expect(reviewToolOutputMock).not.toHaveBeenCalled();
	});

	it('in all mode reviews isError results and forwards structuredContent', async () => {
		const allConfig = effectiveWithMode('all');
		loadEffectiveConfigMock.mockResolvedValue(allConfig);
		reviewToolOutputMock.mockResolvedValue({
			ok: true,
			value: {containsSensitive: false, rationale: 'Safe error.', categories: []},
			cost: 0.001,
			chunksReviewed: 1,
		});
		const state = createRuntimeState();
		const {pi, appendEntry} = makePi();
		const handler = createToolResultHandler(pi, state);

		const result = await handler(makeEvent({isError: true, structuredContent: {ok: false}}), makeContext().context);
		expect(result).toBeUndefined();
		expect(reviewToolOutputMock).toHaveBeenCalledWith(
			expect.anything(),
			allConfig.value,
			expect.objectContaining({isError: true, structuredContent: {ok: false}}),
		);
		expect(appendEntry).not.toHaveBeenCalled();
	});

	it('blocks, aborts, and clears details and structuredContent on sensitive leaks', async () => {
		loadEffectiveConfigMock.mockResolvedValue(effectiveWithMode('all'));
		reviewToolOutputMock.mockResolvedValue({
			ok: true,
			value: {containsSensitive: true, rationale: 'Private key found.', categories: ['private-key']},
			cost: 0.003,
			chunksReviewed: 2,
		});
		const state = createRuntimeState();
		const {pi, appendEntry, sendMessage} = makePi();
		const {context, abort, notify} = makeContext();
		const handler = createToolResultHandler(pi, state);

		const result = await handler(makeEvent({structuredContent: {key: 'PEM'}}), context);
		expect(abort).toHaveBeenCalledOnce();
		expect(result).toMatchObject({isError: true, details: {}});
		expect(result?.content[0]?.text).toContain('private-key');
		expect(state.lastOutputReview?.chunksReviewed).toBe(2);
		expect(appendEntry).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('Output blocked: bash'), 'warning');
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it('fails closed on invalid config or reviewer error', async () => {
		loadEffectiveConfigMock.mockResolvedValue(effectiveWithMode('all'));
		const state = createRuntimeState();
		const handler = createToolResultHandler(makePi().pi, state);

		loadEffectiveConfigMock.mockResolvedValueOnce({ok: false, error: 'corrupt'});
		const badConfig = await handler(makeEvent(), makeContext().context);
		expect(badConfig).toMatchObject({isError: true, details: {}});

		reviewToolOutputMock.mockResolvedValueOnce({
			ok: false, error: 'timeout', cost: 0, chunksReviewed: 1,
		});
		const failed = await handler(makeEvent(), makeContext().context);
		expect(failed).toMatchObject({isError: true, details: {}});
	});

	it('withholds quietly on parent abort and skips empty outputs', async () => {
		loadEffectiveConfigMock.mockResolvedValue(effectiveWithMode('all'));
		const state = createRuntimeState();
		const {pi, appendEntry} = makePi();
		const {context, notify} = makeContext();
		const handler = createToolResultHandler(pi, state);

		reviewToolOutputMock.mockResolvedValueOnce({
			ok: false, error: 'Output review aborted.', cost: 0, chunksReviewed: 0, aborted: true,
		});
		const aborted = await handler(makeEvent(), context);
		expect(aborted?.isError).toBe(true);
		expect(appendEntry).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();

		reviewToolOutputMock.mockResolvedValueOnce({
			ok: true, value: {containsSensitive: false, rationale: 'Empty output.', categories: []}, cost: 0, chunksReviewed: 0,
		});
		expect(await handler(makeEvent({content: []}), context)).toBeUndefined();
		expect(state.tally.allowed).toBe(0);
	});
});
