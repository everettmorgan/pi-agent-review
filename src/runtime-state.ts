import {defaultConfig} from './config.ts';
import {DenialTracker, type DenialTrackerLimits} from './policy/denial-tracker.ts';
import {SessionAllowlist} from './policy/session-allowlist.ts';

export type InputVerdict =
	| 'fast-allow'
	| 'session-allow'
	| 'allow'
	| 'user-allow'
	| 'user-allow-session'
	| 'user-deny'
	| 'hard-deny'
	| 'deny'
	| 'failure';

export type LastInputReview = {
	toolName: string;
	verdict: InputVerdict;
	rationale: string;
	cost: number;
	saferAlternative?: string;
};

export type LastOutputReview = {
	toolName: string;
	containsSensitive: boolean;
	rationale: string;
	categories: string[];
	chunksReviewed: number;
	cost: number;
};

export type ReviewTally = {
	allowed: number;
	asked: number;
	blocked: number;
};

export type RuntimeState = {
	isReviewEnabled: boolean;
	allowlist: SessionAllowlist;
	tracker: DenialTracker;
	tally: ReviewTally;
	sessionCost: number;
	lastInputReview: LastInputReview | undefined;
	lastOutputReview: LastOutputReview | undefined;
};

export function createRuntimeState(limits: DenialTrackerLimits = defaultConfig.review): RuntimeState {
	return {
		isReviewEnabled: true,
		allowlist: new SessionAllowlist(),
		tracker: new DenialTracker(limits),
		tally: {allowed: 0, asked: 0, blocked: 0},
		sessionCost: 0,
		lastInputReview: undefined,
		lastOutputReview: undefined,
	};
}

export function resetSessionState(state: RuntimeState, limits: DenialTrackerLimits = defaultConfig.review): void {
	state.isReviewEnabled = true;
	state.allowlist.clear();
	state.tracker = new DenialTracker(limits);
	state.tally = {allowed: 0, asked: 0, blocked: 0};
	state.sessionCost = 0;
	state.lastInputReview = undefined;
	state.lastOutputReview = undefined;
}
