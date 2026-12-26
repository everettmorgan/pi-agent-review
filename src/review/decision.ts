import {errorMessage, isNonEmptyString, isRecord} from '../shared/guards.ts';

export type InputReviewDecision = {
	decision: 'allow' | 'ask' | 'deny';
	rationale: string;
	saferAlternative?: string;
};

export type OutputReviewDecision = {
	containsSensitive: boolean;
	rationale: string;
	categories: string[];
};

export type ParseResult<T> = {ok: true; value: T} | {ok: false; error: string};

type ScanState = {
	depth: number;
	isInString: boolean;
	isEscaped: boolean;
};

function stepScan(character: string, state: ScanState): 'continue' | 'found' {
	if (state.isInString) {
		if (state.isEscaped) {
			state.isEscaped = false;
		} else if (character === '\\') {
			state.isEscaped = true;
		} else if (character === '"') {
			state.isInString = false;
		}

		return 'continue';
	}

	if (character === '"') {
		state.isInString = true;
		return 'continue';
	}

	if (character === '{') {
		state.depth += 1;
		return 'continue';
	}

	if (character === '}') {
		state.depth -= 1;
		return state.depth === 0 ? 'found' : 'continue';
	}

	return 'continue';
}

export function extractJsonObject(text: string): string | undefined {
	const start = text.indexOf('{');
	if (start === -1) {
		return undefined;
	}

	const state: ScanState = {depth: 0, isInString: false, isEscaped: false};
	for (let index = start; index < text.length; index++) {
		if (stepScan(text[index] ?? '', state) === 'found') {
			return text.slice(start, index + 1);
		}
	}

	return undefined;
}

function parseWithValidator<T>(text: string, validator: (value: unknown) => ParseResult<T>): ParseResult<T> {
	const json = extractJsonObject(text);
	if (json === undefined) {
		return {ok: false, error: 'Reviewer output did not contain a JSON object.'};
	}

	try {
		return validator(JSON.parse(json));
	} catch (error: unknown) {
		return {ok: false, error: `Reviewer output was not valid JSON: ${errorMessage(error)}`};
	}
}

export function validateInputDecision(value: unknown): ParseResult<InputReviewDecision> {
	if (!isRecord(value)) {
		return {ok: false, error: 'Reviewer output must be a JSON object.'};
	}

	if (value.decision !== 'allow' && value.decision !== 'ask' && value.decision !== 'deny') {
		return {ok: false, error: 'Reviewer decision must be allow, ask, or deny.'};
	}

	if (!isNonEmptyString(value.rationale)) {
		return {ok: false, error: 'Reviewer rationale is required.'};
	}

	if (value.saferAlternative !== undefined && typeof value.saferAlternative !== 'string') {
		return {ok: false, error: 'Reviewer saferAlternative must be a string.'};
	}

	return {
		ok: true,
		value: {
			decision: value.decision,
			rationale: value.rationale.trim(),
			...((value.saferAlternative !== undefined && value.saferAlternative.trim() !== '') && {saferAlternative: value.saferAlternative.trim()}),
		},
	};
}

export function parseInputDecisionText(text: string): ParseResult<InputReviewDecision> {
	return parseWithValidator(text, validateInputDecision);
}

export function validateOutputDecision(value: unknown): ParseResult<OutputReviewDecision> {
	if (!isRecord(value)) {
		return {ok: false, error: 'Output review must be a JSON object.'};
	}

	if (typeof value.containsSensitive !== 'boolean') {
		return {ok: false, error: 'Output review containsSensitive must be a boolean.'};
	}

	if (!isNonEmptyString(value.rationale)) {
		return {ok: false, error: 'Output review rationale is required.'};
	}

	const categories = Array.isArray(value.categories)
		? value.categories.filter((category): category is string => typeof category === 'string')
		: [];

	return {
		ok: true,
		value: {
			containsSensitive: value.containsSensitive,
			rationale: value.rationale.trim(),
			categories,
		},
	};
}

export function parseOutputDecisionText(text: string): ParseResult<OutputReviewDecision> {
	return parseWithValidator(text, validateOutputDecision);
}
