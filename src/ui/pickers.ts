import type {AgentReviewConfig, OutputMode, ReviewScope} from '../config.ts';
import {isModelSupportingTools} from '../review/tool-support.ts';

type SelectUiContext = {
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
	};
};

type ModelPickerContext = SelectUiContext & {
	modelRegistry: {
		getAvailable(): Array<{provider: string; id: string; name: string; api: string}>;
		getAvailableOfType?: (type: 'classifier') => Promise<ReadonlyArray<{provider: string; id: string}>>;
	};
};

const doneOption = 'Done';
const currentOption = 'current (use active session model)';
const outputModeOrder: readonly OutputMode[] = ['hybrid', 'all', 'deterministic', 'off'];
const outputModeDescriptions: ReadonlyArray<{mode: OutputMode; label: string}> = [
	{mode: 'hybrid', label: 'hybrid (recommended — 0ms regex on built-ins + LLM on hits/images/MCP)'},
	{mode: 'all', label: 'all (strict — LLM inspects every non-empty tool output)'},
	{mode: 'deterministic', label: 'deterministic (0ms regex only, zero output LLM cost)'},
	{mode: 'off', label: 'off (disable tool output scanning)'},
];

function nextOutputMode(current: OutputMode): OutputMode {
	const index = outputModeOrder.indexOf(current);
	return outputModeOrder[(index + 1) % outputModeOrder.length] ?? 'hybrid';
}

function menuOptions(scope: Required<ReviewScope>): string[] {
	return [
		`Review tool inputs: ${scope.input ? 'on' : 'off'} (enter to toggle)`,
		`Output DLP mode: ${scope.outputMode} (enter to cycle)`,
		`Built-in danger floor: ${scope.builtinDenyFloor ? 'on' : 'off'} (enter to toggle)`,
		`Redacted JSONL audit log: ${scope.audit ? 'on' : 'off'} (enter to toggle)`,
		doneOption,
	];
}

function applyMenuChoice(scope: Required<ReviewScope>, options: string[], choice: string): void {
	switch (choice) {
		case options[0]: {
			scope.input = !scope.input;
			break;
		}

		case options[1]: {
			scope.outputMode = nextOutputMode(scope.outputMode);
			break;
		}

		case options[2]: {
			scope.builtinDenyFloor = !scope.builtinDenyFloor;
			break;
		}

		case options[3]: {
			scope.audit = !scope.audit;
			break;
		}

		default: {
			break;
		}
	}
}

export async function openConfigMenu(context: SelectUiContext, config: AgentReviewConfig): Promise<ReviewScope | undefined> {
	const scope: Required<ReviewScope> = {
		input: config.review.input,
		output: config.review.output,
		outputMode: config.review.outputMode,
		builtinDenyFloor: config.policy.builtinDenyFloor,
		audit: config.review.audit,
	};

	for (;;) {
		const options = menuOptions(scope);
		// eslint-disable-next-line no-await-in-loop
		const choice = await context.ui.select('Agent Review settings', options);
		if (choice === undefined || choice === doneOption) {
			return {...scope, output: scope.outputMode !== 'off'};
		}

		applyMenuChoice(scope, options, choice);
	}
}

export async function openOutputModePicker(context: SelectUiContext, current: OutputMode): Promise<OutputMode | undefined> {
	const options = outputModeDescriptions.map(item => item.label);
	const choice = await context.ui.select(`Tool output DLP mode (current: ${current})`, options);
	const match = outputModeDescriptions.find(item => item.label === choice);
	return match?.mode;
}

async function listClassifierSpecs(registry: ModelPickerContext['modelRegistry']): Promise<string[]> {
	if (typeof registry.getAvailableOfType !== 'function') {
		return [];
	}

	try {
		const classifiers = await registry.getAvailableOfType('classifier');
		return classifiers.map(model => `${model.provider}/${model.id} [classifier]`);
	} catch {
		return [];
	}
}

export async function openModelPicker(context: ModelPickerContext, config: AgentReviewConfig): Promise<string | undefined> {
	const classifierSpecs = await listClassifierSpecs(context.modelRegistry);
	const available = context.modelRegistry.getAvailable();
	const toolCapable = available.filter(model => isModelSupportingTools(model));
	const candidates = toolCapable.length > 0 ? toolCapable : available;
	const specs = candidates.map(model => `${model.provider}/${model.id}`);
	const options = [currentOption, ...classifierSpecs, ...specs];

	const choice = await context.ui.select(
		`Reviewer model (current: ${config.reviewer.provider}/${config.reviewer.model})`,
		options,
	);
	if (choice === undefined) {
		return undefined;
	}

	if (choice === currentOption) {
		return 'current';
	}

	return choice.replace(/ \[classifier\]$/v, '');
}
