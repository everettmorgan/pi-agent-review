import {describe, expect, it} from 'vitest';
import {DenialTracker} from '../src/policy/denial-tracker.ts';

describe('DenialTracker', () => {
	it('trips and latches on consecutive denials', () => {
		const tracker = new DenialTracker({consecutiveDenialLimit: 3, rollingDenialLimit: 10});

		expect(tracker.recordDenied().tripped).toBe(false);
		expect(tracker.recordDenied().tripped).toBe(false);

		const third = tracker.recordDenied();
		expect(third.tripped).toBe(true);
		expect(third.reason).toContain('3 consecutive denials');
		expect(tracker.isTripped().tripped).toBe(true);

		tracker.recordAllowed();
		expect(tracker.isTripped().tripped).toBe(true);
		expect(tracker.snapshot().tripped).toBe(true);
	});

	it('resets consecutive count on allow while still tracking rolling denials', () => {
		const tracker = new DenialTracker({consecutiveDenialLimit: 3, rollingDenialLimit: 4});

		tracker.recordDenied();
		tracker.recordDenied();
		tracker.recordAllowed();
		expect(tracker.snapshot().consecutiveDenials).toBe(0);
		expect(tracker.snapshot().rollingDenials).toBe(2);

		tracker.recordDenied();
		expect(tracker.isTripped().tripped).toBe(false);

		const tripped = tracker.recordDenied();
		expect(tripped.tripped).toBe(true);
		expect(tripped.reason).toContain('rolling window');
	});
});
