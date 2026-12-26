export type DenialTrackerLimits = {
	consecutiveDenialLimit: number;
	rollingDenialLimit: number;
};

export type DenialTrackerResult = {
	tripped: boolean;
	reason?: string;
};

export type TripStatus = {
	tripped: true;
	reason: string;
} | {
	tripped: false;
};

export type DenialTrackerSnapshot = {
	consecutiveDenials: number;
	rollingDenials: number;
	tripped: boolean;
};

const rollingWindowSize = 50;

export class DenialTracker {
	private consecutiveDenials = 0;
	private readonly rollingOutcomes: Array<'allowed' | 'denied'> = [];
	private trippedReason: string | undefined;

	constructor(private readonly limits: DenialTrackerLimits) {}

	private recordOutcome(outcome: 'allowed' | 'denied'): void {
		this.rollingOutcomes.push(outcome);
		if (this.rollingOutcomes.length > rollingWindowSize) {
			this.rollingOutcomes.shift();
		}
	}

	private countRollingDenials(): number {
		return this.rollingOutcomes.filter(outcome => outcome === 'denied').length;
	}

	isTripped(): TripStatus {
		if (this.trippedReason !== undefined) {
			return {tripped: true, reason: this.trippedReason};
		}

		return {tripped: false};
	}

	recordAllowed(): void {
		this.consecutiveDenials = 0;
		this.recordOutcome('allowed');
	}

	recordDenied(): DenialTrackerResult {
		this.consecutiveDenials += 1;
		this.recordOutcome('denied');

		if (this.trippedReason !== undefined) {
			return {tripped: true, reason: this.trippedReason};
		}

		if (this.consecutiveDenials >= this.limits.consecutiveDenialLimit) {
			this.trippedReason = `Agent Review circuit breaker tripped after ${String(this.consecutiveDenials)} consecutive denials.`;
			return {tripped: true, reason: this.trippedReason};
		}

		const rollingDenials = this.countRollingDenials();
		if (rollingDenials >= this.limits.rollingDenialLimit) {
			this.trippedReason = `Agent Review circuit breaker tripped after ${String(rollingDenials)} denials in the rolling window.`;
			return {tripped: true, reason: this.trippedReason};
		}

		return {tripped: false};
	}

	snapshot(): DenialTrackerSnapshot {
		return {
			consecutiveDenials: this.consecutiveDenials,
			rollingDenials: this.countRollingDenials(),
			tripped: this.trippedReason !== undefined,
		};
	}
}
