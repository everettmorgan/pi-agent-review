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

const {reviewToolOutputMock, loadConfigMock} = vi.hoisted(() => ({
	reviewToolOutputMock: vi.fn(),
	loadConfigMock: vi.fn(),
}));

vi.mock('../src/review/output-reviewer.ts', async importOriginal => ({
	...(await importOriginal<typeof OutputReviewer>()),
	reviewToolOutput: reviewToolOutputMock,
}));

vi.mock('../src/config.ts', async importOriginal => ({
	...(await importOriginal<typeof ConfigModule>()),
	loadConfigFromPath: loadConfigMock,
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

describe('createToolResultHandler', () => {
	beforeEach(() => {
		reviewToolOutputMock.mockReset();
		loadConfigMock.mockReset();
		loadConfigMock.mockResolvedValue({ok: true, value: ConfigModule.defaultConfig});
	});

	it('reviews isError results and forwards structuredContent', async () => {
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
			ConfigModule.defaultConfig,
			expect.objectContaining({isError: true, structuredContent: {ok: false}}),
		);
		expect(appendEntry).not.toHaveBeenCalled();
	});

	it('blocks, aborts, and clears details and structuredContent on sensitive leaks', async () => {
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
		const state = createRuntimeState();
		const handler = createToolResultHandler(makePi().pi, state);

		loadConfigMock.mockResolvedValueOnce({ok: false, error: 'corrupt'});
		const badConfig = await handler(makeEvent(), makeContext().context);
		expect(badConfig).toMatchObject({isError: true, details: {}});

		reviewToolOutputMock.mockResolvedValueOnce({
			ok: false, error: 'timeout', cost: 0, chunksReviewed: 1,
		});
		const failed = await handler(makeEvent(), makeContext().context);
		expect(failed).toMatchObject({isError: true, details: {}});
	});

	it('withholds quietly on parent abort and skips empty outputs', async () => {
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
