import type {AgentReviewConfig, ReviewScope} from '../config.ts';
import {isModelSupportingTools} from '../review/tool-support.ts';

type SelectUiContext = {
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
	};
};

type ModelPickerContext = SelectUiContext & {
	modelRegistry: {
		getAvailable(): Array<{provider: string; id: string; name: string; api: string}>;
	};
};

const doneOption = 'Done';
const currentOption = 'current (use active session model)';

function scopeOptions(scope: Required<ReviewScope>): string[] {
	return [
		`Review tool inputs: ${scope.input ? 'on' : 'off'} (enter to toggle)`,
		`Review tool outputs: ${scope.output ? 'on' : 'off'} (enter to toggle)`,
		doneOption,
	];
}

export async function openConfigMenu(context: SelectUiContext, config: AgentReviewConfig): Promise<ReviewScope | undefined> {
	const scope: Required<ReviewScope> = {
		input: config.review.input,
		output: config.review.output,
	};

	for (;;) {
		const options = scopeOptions(scope);
		// eslint-disable-next-line no-await-in-loop
		const choice = await context.ui.select('Agent Review stages', options);
		if (choice === undefined || choice === doneOption) {
			return scope;
		}

		if (choice === options[0]) {
			scope.input = !scope.input;
		} else {
			scope.output = !scope.output;
		}
	}
}

export async function openModelPicker(context: ModelPickerContext, config: AgentReviewConfig): Promise<string | undefined> {
	const available = context.modelRegistry.getAvailable();
	const toolCapable = available.filter(model => isModelSupportingTools(model));
	const candidates = toolCapable.length > 0 ? toolCapable : available;
	const specs = candidates.map(model => `${model.provider}/${model.id}`);
	const options = [currentOption, ...specs];

	const choice = await context.ui.select(
		`Reviewer model (current: ${config.reviewer.provider}/${config.reviewer.model})`,
		options,
	);
	return choice === currentOption ? 'current' : choice;
}
