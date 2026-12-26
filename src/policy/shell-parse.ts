import path from 'node:path';

export type ParsedShellCommand = {
	rawBinary: string;
	binary: string;
	args: string[];
	allTokens: string[];
	redirects: string[];
};

const maxUnwrapDepth = 3;
const wrapperCommands = new Set(['command', 'nohup', 'nice', 'time', 'exec', 'sudo', 'doas']);
const shellExecutables = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const envAssignmentPattern = /^[A-Z_a-z]\w*=/v;
const redirectTokens = new Set(['<', '>', '>>', '2>', '2>>', '&>', '&>>', '<>']);
const separatorTokens = new Set(['|', '||', '&&', ';', '&', '\n', '(', ')']);
const twoCharOperators = new Set(['&&', '||', '>>', '2>', '&>', '<>', '$(']);
const oneCharOperators = new Set(['|', ';', '&', '<', '>', '\n', '(', ')']);
const whitespaceChars = new Set([' ', '\t', '\r']);
const hexEscapePattern = /^[\da-f]{2}/iv;
const octalEscapePattern = /^[0-7]{1,3}/v;

type LexState = {
	input: string;
	index: number;
	current: string;
	tokens: string[];
};

function flushCurrent(state: LexState): void {
	if (state.current === '') {
		return;
	}

	state.tokens.push(state.current);
	state.current = '';
}

function decodeAnsiEscape(input: string, index: number): {text: string; nextIndex: number} {
	const next = input.at(index) ?? '';
	if (next === 'n') {
		return {text: '\n', nextIndex: index + 1};
	}

	if (next === 'r') {
		return {text: '\r', nextIndex: index + 1};
	}

	if (next === 't') {
		return {text: '\t', nextIndex: index + 1};
	}

	if (next === 'x') {
		const slice = input.slice(index + 1, index + 3);
		if (hexEscapePattern.test(slice)) {
			return {text: String.fromCodePoint(Number.parseInt(slice, 16)), nextIndex: index + 3};
		}
	}

	const octalMatch = octalEscapePattern.exec(input.slice(index, index + 3));
	if (octalMatch !== null) {
		const digits = octalMatch[0];
		return {text: String.fromCodePoint(Number.parseInt(digits, 8) % 256), nextIndex: index + digits.length};
	}

	return {text: next, nextIndex: index + 1};
}

function readAnsiQuote(state: LexState): void {
	state.index += 2;
	while (state.index < state.input.length) {
		const ch = state.input.at(state.index) ?? '';
		if (ch === '\'') {
			state.index += 1;
			return;
		}

		if (ch === '\\' && state.index + 1 < state.input.length) {
			const decoded = decodeAnsiEscape(state.input, state.index + 1);
			state.current += decoded.text;
			state.index = decoded.nextIndex;
		} else {
			state.current += ch;
			state.index += 1;
		}
	}
}

function readSingleQuote(state: LexState): void {
	state.index += 1;
	while (state.index < state.input.length) {
		const ch = state.input.at(state.index) ?? '';
		state.index += 1;
		if (ch === '\'') {
			return;
		}

		state.current += ch;
	}
}

function readDoubleQuote(state: LexState): void {
	state.index += 1;
	while (state.index < state.input.length) {
		const ch = state.input.at(state.index) ?? '';
		if (ch === '"') {
			state.index += 1;
			return;
		}

		if (ch === '\\' && state.index + 1 < state.input.length) {
			state.current += state.input.at(state.index + 1) ?? '';
			state.index += 2;
		} else {
			state.current += ch;
			state.index += 1;
		}
	}
}

function readOperator(state: LexState): boolean {
	const three = state.input.slice(state.index, state.index + 3);
	if (three === '&>>') {
		flushCurrent(state);
		state.tokens.push(three);
		state.index += 3;
		return true;
	}

	const two = state.input.slice(state.index, state.index + 2);
	if (twoCharOperators.has(two)) {
		flushCurrent(state);
		state.tokens.push(two === '$(' ? '(' : two);
		state.index += 2;
		return true;
	}

	const one = state.input.at(state.index) ?? '';
	if (oneCharOperators.has(one)) {
		flushCurrent(state);
		state.tokens.push(one);
		state.index += 1;
		return true;
	}

	return false;
}

function tryReadQuoteOrEscape(state: LexState, ch: string): boolean {
	if (ch === '$' && state.input.at(state.index + 1) === '\'') {
		readAnsiQuote(state);
		return true;
	}

	if (ch === '\'') {
		readSingleQuote(state);
		return true;
	}

	if (ch === '"') {
		readDoubleQuote(state);
		return true;
	}

	if (ch === '\\' && state.index + 1 < state.input.length) {
		state.current += state.input.at(state.index + 1) ?? '';
		state.index += 2;
		return true;
	}

	return false;
}

function stepLexChar(state: LexState): void {
	const ch = state.input.at(state.index) ?? '';
	if (tryReadQuoteOrEscape(state, ch)) {
		return;
	}

	if (whitespaceChars.has(ch)) {
		flushCurrent(state);
		state.index += 1;
		return;
	}

	if (!readOperator(state)) {
		state.current += ch;
		state.index += 1;
	}
}

function tokenizeShell(input: string): string[] {
	const state: LexState = {
		input, index: 0, current: '', tokens: [],
	};
	while (state.index < input.length) {
		stepLexChar(state);
	}

	flushCurrent(state);
	return state.tokens;
}

function splitSegments(tokens: string[]): string[][] {
	const segments: string[][] = [];
	let current: string[] = [];
	for (const token of tokens) {
		if (separatorTokens.has(token)) {
			if (current.length > 0) {
				segments.push(current);
				current = [];
			}
		} else {
			current.push(token);
		}
	}

	if (current.length > 0) {
		segments.push(current);
	}

	return segments;
}

function basenameLower(token: string): string {
	return path.posix.basename(token.replaceAll('\\', '/')).toLowerCase();
}

function skipEnvAssignments(tokens: string[], startIndex: number): number {
	let index = startIndex;
	while (index < tokens.length && envAssignmentPattern.test(tokens.at(index) ?? '')) {
		index += 1;
	}

	return index;
}

function skipTimeoutArgs(tokens: string[], startIndex: number): number {
	let index = startIndex;
	while (index < tokens.length && (tokens.at(index) ?? '').startsWith('-')) {
		index += 1;
	}

	return index < tokens.length ? index + 1 : index;
}

function extractRedirects(rawTokens: string[]): {words: string[]; redirects: string[]} {
	const redirects: string[] = [];
	const words: string[] = [];
	for (let index = 0; index < rawTokens.length; index += 1) {
		const token = rawTokens.at(index) ?? '';
		if (redirectTokens.has(token)) {
			const target = rawTokens.at(index + 1);
			if (target !== undefined) {
				redirects.push(target);
				index += 1;
			}
		} else {
			words.push(token);
		}
	}

	return {words, redirects};
}

function unwrapWrappers(rawTokens: string[]): {tokens: string[]; redirects: string[]} {
	const {words, redirects} = extractRedirects(rawTokens);
	let start = skipEnvAssignments(words, 0);
	while (start < words.length) {
		const bin = basenameLower(words.at(start) ?? '');
		if (bin === 'env') {
			start = skipEnvAssignments(words, start + 1);
		} else if (bin === 'timeout') {
			start = skipTimeoutArgs(words, start + 1);
		} else if (wrapperCommands.has(bin)) {
			start += 1;
			while (start < words.length && (words.at(start) ?? '').startsWith('-')) {
				start += 1;
			}
		} else {
			break;
		}
	}

	return {tokens: words.slice(start), redirects};
}

function extractInlineShellScript(command: ParsedShellCommand): string | undefined {
	if (!shellExecutables.has(command.binary)) {
		return undefined;
	}

	for (let index = 0; index < command.args.length; index += 1) {
		const arg = command.args.at(index) ?? '';
		if (arg === '--command' || (arg.startsWith('-') && !arg.startsWith('--') && arg.includes('c') && /^-[a-z]+$/v.test(arg))) {
			return command.args.at(index + 1);
		}
	}

	return undefined;
}

function parseAtDepth(input: string, depth: number, out: ParsedShellCommand[]): void {
	if (depth > maxUnwrapDepth) {
		return;
	}

	for (const segment of splitSegments(tokenizeShell(input))) {
		const {tokens, redirects} = unwrapWrappers(segment);
		const rawBinary = tokens.at(0) ?? '';
		const parsed: ParsedShellCommand = {
			rawBinary,
			binary: rawBinary === '' ? '' : basenameLower(rawBinary),
			args: tokens.slice(1),
			allTokens: tokens,
			redirects,
		};
		if (rawBinary !== '' || redirects.length > 0) {
			out.push(parsed);
		}

		const nested = extractInlineShellScript(parsed);
		if (nested !== undefined && nested.trim() !== '') {
			parseAtDepth(nested, depth + 1, out);
		}
	}
}

export function parseShellCommands(command: string): ParsedShellCommand[] {
	const commands: ParsedShellCommand[] = [];
	parseAtDepth(command, 0, commands);
	return commands;
}

function pushTokenVariants(token: string, out: string[]): void {
	const cleaned = token.replace(/^@+/v, '');
	if (cleaned !== '') {
		out.push(cleaned);
	}

	const eqIndex = token.indexOf('=');
	if (eqIndex > 0 && eqIndex + 1 < token.length) {
		const value = token.slice(eqIndex + 1).replace(/^@+/v, '');
		if (value !== '') {
			out.push(value);
		}
	}
}

export function extractShellPathTokens(command: string): string[] {
	const tokens: string[] = [];
	for (const segment of splitSegments(tokenizeShell(command))) {
		for (const token of segment) {
			if (!redirectTokens.has(token)) {
				pushTokenVariants(token, tokens);
			}
		}
	}

	for (const cmd of parseShellCommands(command)) {
		for (const token of [...cmd.allTokens, ...cmd.redirects]) {
			pushTokenVariants(token, tokens);
		}
	}

	return [...new Set(tokens)];
}
