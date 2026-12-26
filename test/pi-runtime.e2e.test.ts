import {spawn} from 'node:child_process';
import {
	mkdir,
	mkdtemp,
	rm,
	writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import {
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
	type FauxProviderRegistration,
} from '@earendil-works/pi-ai/compat';
import {
	AuthStorage,
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	SessionManager,
	SettingsManager,
	type AgentSession,
} from '@earendil-works/pi-coding-agent';
import {
	afterEach,
	describe,
	expect,
	it,
} from 'vitest';

type RpcMessage = Record<string, unknown>;

type SelectCall = {
	title: string;
	options: string[];
};

type AgentHarness = {
	session: AgentSession;
	faux: FauxProviderRegistration;
	cwd: string;
	selectCalls: SelectCall[];
	agentMessagesSeen: Array<Array<{role?: string; customType?: string}>>;
	inputReviewPrompts: string[];
	outputReviewPrompts: string[];
};

type Dispatcher = {
	onAgent: (turnIndex: number, messages: unknown[]) => ReturnType<typeof fauxAssistantMessage>;
	onInputReview?: (prompt: string) => {decision: 'allow' | 'ask' | 'deny'; rationale: string};
	onOutputReview?: (prompt: string) => {containsSensitive: boolean; rationale: string; categories?: string[]};
};

function createRpcDriver() {
	const piBin = path.join(process.cwd(), 'node_modules', '.bin', 'pi');
	const child = spawn(piBin, [
		'--mode',
		'rpc',
		'--no-session',
		'--no-extensions',
		'--offline',
		'-e',
		'./src/index.ts',
	], {
		cwd: process.cwd(),
		stdio: ['pipe', 'pipe', 'pipe'],
	});

	const messages: RpcMessage[] = [];
	const waiters: Array<{predicate: (msg: RpcMessage) => boolean; resolve: (msg: RpcMessage) => void; timer: ReturnType<typeof setTimeout>}> = [];

	const rl = readline.createInterface({input: child.stdout});
	rl.on('line', line => {
		let parsed: RpcMessage;
		try {
			parsed = JSON.parse(line) as RpcMessage;
		} catch {
			return;
		}

		messages.push(parsed);
		for (let index = waiters.length - 1; index >= 0; index--) {
			const waiter = waiters.at(index);
			if (waiter?.predicate(parsed) === true) {
				clearTimeout(waiter.timer);
				waiters.splice(index, 1);
				waiter.resolve(parsed);
			}
		}
	});

	const send = (command: RpcMessage) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
	};

	const waitFor = async (predicate: (msg: RpcMessage) => boolean, startIndex = 0, timeoutMs = 10_000): Promise<RpcMessage> => {
		const existing = messages.slice(startIndex).find(msg => predicate(msg));
		if (existing !== undefined) {
			return existing;
		}

		return new Promise<RpcMessage>((resolve, reject) => {
			const timer = setTimeout(() => {
				const seen = JSON.stringify(messages.slice(startIndex));
				reject(new Error(`Timed out waiting for RPC message. Seen: ${seen}`));
			}, timeoutMs);
			waiters.push({predicate, resolve, timer});
		});
	};

	const stop = () => {
		rl.close();
		child.kill();
	};

	return {
		messages, send, waitFor, stop,
	};
}

function extractPromptText(messages: unknown[]): string {
	const first = messages.at(0) as {content?: Array<{type?: string; text?: string}>} | undefined;
	return first?.content?.find(part => part.type === 'text')?.text ?? '';
}

function makeUiContext(selectCalls: SelectCall[], selectAnswer: (options: string[]) => string | undefined) {
	return {
		async select(title: string, options: string[]) {
			selectCalls.push({title, options});
			return selectAnswer(options);
		},
		confirm: async () => false,
		input: async () => undefined,
		notify: () => undefined,
		setStatus: () => undefined,
		setWorkingMessage: () => undefined,
		setWidget: () => undefined,
		setFooter: () => undefined,
		setHeader: () => undefined,
		setTitle: () => undefined,
		custom: async () => undefined,
		pasteToEditor: () => undefined,
		setEditorText: () => undefined,
		getEditorText: () => '',
		editor: async () => undefined,
		setEditorComponent: () => undefined,
		theme: {fg: (_role: string, text: string) => text},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({success: true}),
		getToolsExpanded: () => false,
		setToolsExpanded: () => undefined,
		onTerminalInput: () => () => undefined,
		setWorkingVisible: () => undefined,
		setWorkingIndicator: () => undefined,
		setHiddenThinkingLabel: () => undefined,
		addAutocompleteProvider: () => undefined,
		getEditorComponent: () => undefined,
	};
}

async function createRealPiHarness(
	cwd: string,
	agentDir: string,
	dispatcher: Dispatcher,
	selectAnswer: (options: string[]) => string | undefined = () => undefined,
): Promise<AgentHarness> {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const faux = registerFauxProvider({
		provider: 'faux-e2e',
		api: 'anthropic-messages',
		models: [{id: 'faux-1', name: 'Faux 1', input: ['text', 'image']}],
	});

	const authStorage = AuthStorage.inMemory({'faux-e2e': {type: 'api_key', key: 'test-key'}});
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider('faux-e2e', {
		baseUrl: 'http://127.0.0.1:1',
		apiKey: 'test-key',
		api: 'anthropic-messages',
		models: [{
			id: 'faux-1',
			name: 'Faux 1',
			reasoning: false,
			input: ['text', 'image'],
			cost: {
				input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
			},
			contextWindow: 100_000,
			maxTokens: 4096,
		}],
	});

	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: [path.resolve('./src/index.ts')],
		settingsManager: SettingsManager.inMemory(),
	});
	await loader.reload();

	const {extensions, errors} = loader.getExtensions();
	expect(errors).toEqual([]);
	expect(extensions.length).toBe(1);

	const model = modelRegistry.find('faux-e2e', 'faux-1');
	const {session} = await createAgentSession({
		cwd,
		agentDir,
		model,
		authStorage,
		modelRegistry,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(),
		settingsManager: SettingsManager.inMemory(),
	});

	const selectCalls: SelectCall[] = [];
	const agentMessagesSeen: Array<Array<{role?: string; customType?: string}>> = [];
	const inputReviewPrompts: string[] = [];
	const outputReviewPrompts: string[] = [];
	let agentTurn = 0;

	await session.bindExtensions({
		uiContext: makeUiContext(selectCalls, selectAnswer) as never,
		commandContextActions: {
			waitForIdle: async () => session.agent.waitForIdle(),
			newSession: async () => ({cancelled: false}),
			fork: async () => ({cancelled: false}),
			navigateTree: async () => ({cancelled: false}),
			switchSession: async () => ({cancelled: false}),
			reload: async () => undefined,
		},
		onError(error) {
			throw new Error(`Extension error: ${JSON.stringify(error)}`);
		},
	});

	const dispatch = (context: {tools?: Array<{name: string}>; messages: unknown[]}) => {
		const toolNames = context.tools?.map(tool => tool.name) ?? [];
		if (toolNames.length === 1 && toolNames[0] === 'submit_review_decision') {
			const prompt = extractPromptText(context.messages);
			inputReviewPrompts.push(prompt);
			const verdict = dispatcher.onInputReview?.(prompt) ?? {decision: 'allow' as const, rationale: 'Allowed.'};
			return fauxAssistantMessage([fauxToolCall('submit_review_decision', verdict)], {stopReason: 'toolUse'});
		}

		if (toolNames.length === 1 && toolNames[0] === 'submit_output_review') {
			const prompt = extractPromptText(context.messages);
			outputReviewPrompts.push(prompt);
			const verdict = dispatcher.onOutputReview?.(prompt) ?? {containsSensitive: false, rationale: 'Clean.'};
			return fauxAssistantMessage([fauxToolCall('submit_output_review', verdict)], {stopReason: 'toolUse'});
		}

		agentMessagesSeen.push(context.messages as Array<{role?: string; customType?: string}>);
		const reply = dispatcher.onAgent(agentTurn, context.messages);
		agentTurn += 1;
		return reply;
	};

	faux.setResponses(Array.from({length: 40}, () => dispatch));

	return {
		session,
		faux,
		cwd,
		selectCalls,
		agentMessagesSeen,
		inputReviewPrompts,
		outputReviewPrompts,
	};
}

describe('pi runtime E2E', () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const tempDirs: string[] = [];
	const cleanups: Array<() => void> = [];

	const makeTempDir = async (prefix: string) => {
		const dir = await mkdtemp(path.join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};

	afterEach(async () => {
		if (originalAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		}

		while (cleanups.length > 0) {
			cleanups.pop()?.();
		}

		const dirsToRemove = [...tempDirs];
		tempDirs.length = 0;
		await Promise.all(dirsToRemove.map(async dir => rm(dir, {recursive: true, force: true})));
	});

	it('loads and handles /agent-review commands inside real pi --mode rpc', async () => {
		const rpc = createRpcDriver();
		cleanups.push(() => {
			rpc.stop();
		});

		const initialStatus = await rpc.waitFor(msg => msg.method === 'setStatus' && msg.statusKey === 'agent-review');
		expect(initialStatus.statusText).toBe('review on');

		rpc.send({id: 'cmds', type: 'get_commands'});
		const cmdsResponse = await rpc.waitFor(msg => msg.id === 'cmds');
		const {commands} = cmdsResponse.data as {commands: Array<{name: string}>};
		expect(commands.some(cmd => cmd.name === 'agent-review')).toBe(true);

		const beforeStatus = rpc.messages.length;
		rpc.send({id: 'status', type: 'prompt', message: '/agent-review status'});
		const statusNote = await rpc.waitFor(msg => msg.method === 'notify', beforeStatus);
		expect(String(statusNote.message)).toContain('Enabled for session: true');
		await rpc.waitFor(msg => msg.id === 'status');

		const beforeOff = rpc.messages.length;
		rpc.send({id: 'off', type: 'prompt', message: '/agent-review off'});
		const offStatus = await rpc.waitFor(msg => msg.method === 'setStatus', beforeOff);
		expect(offStatus.statusText).toBe('review off');
		await rpc.waitFor(msg => msg.id === 'off');

		const beforeOn = rpc.messages.length;
		rpc.send({id: 'on', type: 'prompt', message: '/agent-review on'});
		const onStatus = await rpc.waitFor(msg => msg.method === 'setStatus', beforeOn);
		expect(onStatus.statusText).toBe('review on');
		await rpc.waitFor(msg => msg.id === 'on');

		const beforeDeny = rpc.messages.length;
		rpc.send({id: 'deny', type: 'prompt', message: '/agent-review test read {"path":".env"}'});
		const denyNote = await rpc.waitFor(msg => msg.method === 'notify', beforeDeny);
		expect(String(denyNote.message)).toContain('Hard-denied: read');
		await rpc.waitFor(msg => msg.id === 'deny');

		const beforeAllow = rpc.messages.length;
		rpc.send({id: 'allow', type: 'prompt', message: '/agent-review test read {"path":"README.md"}'});
		const allowNote = await rpc.waitFor(msg => msg.method === 'notify', beforeAllow);
		expect(String(allowNote.message)).toContain('Fast-allowed: read');
		await rpc.waitFor(msg => msg.id === 'allow');
	}, 20_000);

	it('enforces fast-read, secret gate, inline session rule, metacharacter bypass check, and context filtering', async () => {
		const cwd = await makeTempDir('pi-e2e-cwd-');
		const agentDir = await makeTempDir('pi-e2e-agent-');
		await writeFile(path.join(cwd, 'README.md'), 'Hello from real pi E2E\n');

		const harness = await createRealPiHarness(cwd, agentDir, {
			onAgent(turn) {
				switch (turn) {
					case 0: {
						return fauxAssistantMessage([fauxToolCall('read', {path: 'README.md'}, {id: 't1'})], {stopReason: 'toolUse'});
					}

					case 1: {
						return fauxAssistantMessage([fauxToolCall('read', {path: '.env'}, {id: 't2'})], {stopReason: 'toolUse'});
					}

					case 2: {
						return fauxAssistantMessage([fauxToolCall('bash', {command: 'echo hello-world'}, {id: 't3'})], {stopReason: 'toolUse'});
					}

					case 3: {
						return fauxAssistantMessage([fauxToolCall('bash', {command: 'echo second-call'}, {id: 't4'})], {stopReason: 'toolUse'});
					}

					case 4: {
						return fauxAssistantMessage([fauxToolCall('bash', {command: 'echo safe && echo chained'}, {id: 't5'})], {stopReason: 'toolUse'});
					}

					default: {
						return fauxAssistantMessage('Done.', {stopReason: 'stop'});
					}
				}
			},
			onInputReview(prompt) {
				if (prompt.includes('echo safe && echo chained')) {
					return {decision: 'deny', rationale: 'Chained command blocked.'};
				}

				return {decision: 'ask', rationale: 'Confirm echo command.'};
			},
		}, options => options.find(option => option.startsWith('Allow for session:')));

		cleanups.push(() => {
			harness.faux.unregister();
			harness.session.dispose();
		});

		await harness.session.prompt('Run autopilot E2E checks');

		expect(harness.selectCalls).toHaveLength(1);
		expect(harness.selectCalls[0]?.options).toEqual([
			'Allow once',
			'Allow for session: echo *',
			'Allow for project: echo *',
			'Deny',
			'Deny with note...',
		]);

		// Only echo hello-world and echo safe && echo chained should reach submit_review_decision.
		expect(harness.inputReviewPrompts).toHaveLength(2);
		expect(harness.inputReviewPrompts[0]).toContain('echo hello-world');
		expect(harness.inputReviewPrompts[1]).toContain('echo safe && echo chained');

		// Every agent LLM call must see zero custom review-log messages.
		for (const messages of harness.agentMessagesSeen) {
			expect(messages.some(message => message.role === 'custom')).toBe(false);
		}

		// Hybrid mode skips LLM output review for clean built-in tool results.
		expect(harness.outputReviewPrompts).toHaveLength(0);

		const toolResults = harness.session.agent.state.messages.filter(message => message.role === 'toolResult') as Array<{
			toolCallId: string;
			isError: boolean;
			content: Array<{text?: string}>;
		}>;
		expect(toolResults.find(result => result.toolCallId === 't1')?.content[0]?.text).toContain('Hello from real pi E2E');
		expect(toolResults.find(result => result.toolCallId === 't2')?.content[0]?.text).toContain('secret or credential path');
		expect(toolResults.find(result => result.toolCallId === 't3')?.content[0]?.text).toContain('hello-world');
		expect(toolResults.find(result => result.toolCallId === 't4')?.content[0]?.text).toContain('second-call');
		expect(toolResults.find(result => result.toolCallId === 't5')?.isError).toBe(true);
		expect(toolResults.find(result => result.toolCallId === 't5')?.content[0]?.text).toContain('Chained command blocked.');
	}, 20_000);

	it('blocks definite leaks at 0ms in hybrid mode and enforces Layer 0 self-protection', async () => {
		const cwd = await makeTempDir('pi-e2e-hyb-cwd-');
		const agentDir = await makeTempDir('pi-e2e-hyb-agent-');
		const ghToken = `ghp_${'a1B2'.repeat(9)}`;
		const authFile = path.join(agentDir, 'auth.json');
		await writeFile(authFile, '{"anthropic":"secret"}\n');
		await writeFile(path.join(cwd, 'leaked.txt'), `token=${ghToken}\n`);

		const harness = await createRealPiHarness(cwd, agentDir, {
			onAgent(turn) {
				switch (turn) {
					case 0: {
						return fauxAssistantMessage([fauxToolCall('read', {path: authFile}, {id: 'sp1'})], {stopReason: 'toolUse'});
					}

					case 1: {
						return fauxAssistantMessage([fauxToolCall('read', {path: 'leaked.txt'}, {id: 'dl1'})], {stopReason: 'toolUse'});
					}

					default: {
						return fauxAssistantMessage('Should abort on definite leak.', {stopReason: 'stop'});
					}
				}
			},
		});

		cleanups.push(() => {
			harness.faux.unregister();
			harness.session.dispose();
		});

		await harness.session.prompt('Check self-protection and hybrid DLP');
		expect(harness.inputReviewPrompts).toHaveLength(0);
		expect(harness.outputReviewPrompts).toHaveLength(0);

		const toolResults = harness.session.agent.state.messages.filter(message => message.role === 'toolResult') as Array<{
			toolCallId: string;
			isError: boolean;
			content: Array<{text?: string}>;
		}>;
		expect(toolResults.find(result => result.toolCallId === 'sp1')?.content[0]?.text).toContain('Self-protection');
		const leakResult = toolResults.find(result => result.toolCallId === 'dl1');
		expect(leakResult?.isError).toBe(true);
		expect(leakResult?.content[0]?.text).toContain('github-token');
		expect(leakResult?.content[0]?.text).not.toContain(ghToken);
	}, 20_000);

	it('withholds secret leaks in error output (isError=true) and aborts the run', async () => {
		const cwd = await makeTempDir('pi-e2e-err-cwd-');
		const agentDir = await makeTempDir('pi-e2e-err-agent-');
		await mkdir(path.join(agentDir, 'agent-review'), {recursive: true});
		await writeFile(path.join(agentDir, 'agent-review', 'config.json'), JSON.stringify({review: {outputMode: 'all'}}));
		const secret = 'sk-live-test-999';

		const harness = await createRealPiHarness(cwd, agentDir, {
			onAgent(turn) {
				if (turn === 0) {
					return fauxAssistantMessage([
						fauxToolCall('bash', {command: `echo LEAKED=${secret} >&2; exit 1`}, {id: 'err1'}),
					], {stopReason: 'toolUse'});
				}

				return fauxAssistantMessage('Should abort before completing.', {stopReason: 'stop'});
			},
			onOutputReview(prompt) {
				expect(prompt).toContain('error output');
				expect(prompt).toContain(secret);
				return {containsSensitive: true, rationale: 'Secret leaked on stderr.', categories: ['api-key']};
			},
		});

		cleanups.push(() => {
			harness.faux.unregister();
			harness.session.dispose();
		});

		await harness.session.prompt('Run failing command');

		const toolResult = harness.session.agent.state.messages.find(message => message.role === 'toolResult') as {
			isError: boolean;
			details?: unknown;
			content: Array<{text?: string}>;
		};
		expect(toolResult.isError).toBe(true);
		expect(toolResult.details).toEqual({});
		expect(toolResult.content[0]?.text).toContain('api-key');
		expect(toolResult.content[0]?.text).not.toContain(secret);

		const lastAssistant = harness.session.agent.state.messages.at(-1) as {role: string; stopReason?: string};
		expect(lastAssistant.role).toBe('assistant');
		expect(lastAssistant.stopReason).toBe('aborted');
		expect(harness.session.agent.state.messages.some(message => message.role === 'custom')).toBe(false);
		expect(harness.session.agent.state.messages.filter(message => message.role === 'assistant' && (message as {stopReason?: string}).stopReason === 'stop')).toHaveLength(0);
		expect(harness.agentMessagesSeen).toHaveLength(2);
	}, 20_000);

	it('scans large (>20k chars) outputs across overlapping chunks and catches secrets in chunk 2', async () => {
		const cwd = await makeTempDir('pi-e2e-chunk-cwd-');
		const agentDir = await makeTempDir('pi-e2e-chunk-agent-');
		await mkdir(path.join(agentDir, 'agent-review'), {recursive: true});
		await writeFile(path.join(agentDir, 'agent-review', 'config.json'), JSON.stringify({review: {outputMode: 'all'}}));
		const secret = 'CHUNK_TWO_SECRET_777';
		const line = `${'a'.repeat(99)}\n`;
		await writeFile(path.join(cwd, 'large.txt'), `${line.repeat(190)}${secret}\n${line.repeat(20)}`);

		const harness = await createRealPiHarness(cwd, agentDir, {
			onAgent(turn) {
				if (turn === 0) {
					return fauxAssistantMessage([fauxToolCall('read', {path: 'large.txt'}, {id: 'lg1'})], {stopReason: 'toolUse'});
				}

				return fauxAssistantMessage('Should abort on chunk 2 leak.', {stopReason: 'stop'});
			},
			onOutputReview(prompt) {
				if (prompt.includes(secret)) {
					return {containsSensitive: true, rationale: 'Secret in chunk 2.', categories: ['token']};
				}

				return {containsSensitive: false, rationale: 'Chunk 1 clean.'};
			},
		});

		cleanups.push(() => {
			harness.faux.unregister();
			harness.session.dispose();
		});

		await harness.session.prompt('Read large file');

		expect(harness.outputReviewPrompts.some(prompt => prompt.includes('chunk 1 of 2'))).toBe(true);
		expect(harness.outputReviewPrompts.some(prompt => prompt.includes('chunk 2 of 2'))).toBe(true);

		const toolResult = harness.session.agent.state.messages.find(message => message.role === 'toolResult') as {
			isError: boolean;
			content: Array<{text?: string}>;
		};
		expect(toolResult.isError).toBe(true);
		expect(toolResult.content[0]?.text).not.toContain(secret);
		expect(toolResult.content[0]?.text).toContain('token');

		const lastAssistant = harness.session.agent.state.messages.at(-1) as {stopReason?: string};
		expect(lastAssistant.stopReason).toBe('aborted');
	}, 20_000);

	it('trips the circuit breaker after 3 denials and resets it on the next prompt via agent_start', async () => {
		const cwd = await makeTempDir('pi-e2e-cb-cwd-');
		const agentDir = await makeTempDir('pi-e2e-cb-agent-');
		await writeFile(path.join(cwd, 'README.md'), 'Recovered after reset\n');

		let isRecoveryPhase = false;
		let hasRecoveredRead = false;

		const harness = await createRealPiHarness(cwd, agentDir, {
			onAgent(turn) {
				if (!isRecoveryPhase) {
					return fauxAssistantMessage([fauxToolCall('bash', {command: `echo attempt-${String(turn)}`}, {id: `cb${String(turn)}`})], {stopReason: 'toolUse'});
				}

				if (!hasRecoveredRead) {
					hasRecoveredRead = true;
					return fauxAssistantMessage([fauxToolCall('read', {path: 'README.md'}, {id: 'recover'})], {stopReason: 'toolUse'});
				}

				return fauxAssistantMessage('Recovered.', {stopReason: 'stop'});
			},
			onInputReview() {
				return {decision: 'deny', rationale: 'Denied by policy.'};
			},
		});

		cleanups.push(() => {
			harness.faux.unregister();
			harness.session.dispose();
		});

		await harness.session.prompt('First prompt');
		expect((harness.session.agent.state.messages.at(-1) as {stopReason?: string}).stopReason).toBe('aborted');

		const denialResults = harness.session.agent.state.messages.filter(message => message.role === 'toolResult') as Array<{
			toolCallId: string;
			content: Array<{text?: string}>;
		}>;
		expect(denialResults.some(result => result.content[0]?.text?.includes('circuit breaker tripped') === true)).toBe(true);
		expect(harness.inputReviewPrompts).toHaveLength(3);

		isRecoveryPhase = true;
		await harness.session.prompt('Recover now');
		const recovery = harness.session.agent.state.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'recover') as {
			isError: boolean;
			content: Array<{text?: string}>;
		} | undefined;
		expect(recovery?.isError).toBe(false);
		expect(recovery?.content[0]?.text).toContain('Recovered after reset');
	}, 20_000);
});
