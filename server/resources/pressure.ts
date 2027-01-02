// Turns a sample into one of three levels. Rising is immediate; falling needs a margin
// and a quiet period, so the scheduler does not flip between two states.

import type { HostSample, PressureLevel, ResourceSettings } from '../../shared/resources.ts';

const RANK: Record<PressureLevel, number> = { ok: 0, elevated: 1, critical: 2 };
const round = (n: number) => Math.round(n * 10) / 10;

export interface Assessment {
	level: PressureLevel;
	reasons: string[];
	/** Something that stopping an agent can relieve is critical. */
	relievable: boolean;
}

/** `margin` above 1 makes every threshold stricter; it is used before relaxing. */
export function assess(sample: HostSample, s: ResourceSettings, margin = 1): Assessment {
	const found: { level: PressureLevel; reason: string; relievable: boolean }[] = [];
	const above = (value: number | null | undefined, elevated: number, critical: number | null, text: (v: number) => string) => {
		if (value === null || value === undefined) return;
		if (critical !== null && value >= critical / margin) found.push({ level: 'critical', reason: text(value), relievable: true });
		else if (value >= elevated / margin) found.push({ level: 'elevated', reason: text(value), relievable: false });
	};
	const free = sample.memAvailableMb;
	if (free < s.minAvailableMb * margin) found.push({ level: 'critical', reason: `only ${round(free / 1024)} GB of memory is available`, relievable: true });
	else if (free < s.minAvailableMb * 1.5 * margin) found.push({ level: 'elevated', reason: `memory is getting low (${round(free / 1024)} GB available)`, relievable: false });

	if (sample.diskFreeMb !== null && sample.diskTotalMb) {
		const percent = (100 * sample.diskFreeMb) / sample.diskTotalMb;
		const text = `${round(percent)}% of the disk is free (${round(sample.diskFreeMb / 1024)} GB)`;
		// Stopping an agent frees no disk space; it only helps once the disk is nearly full.
		if (percent < s.diskCriticalPercent * margin) found.push({ level: 'critical', reason: `only ${text}`, relievable: percent < s.diskCriticalPercent / 2 });
		else if (percent < s.diskElevatedPercent * margin) found.push({ level: 'elevated', reason: `only ${text}`, relievable: false });
	}
	above(sample.cpuPercent, 90, null, (v) => `the processors are ${v}% busy`);
	above(sample.psi?.cpuSome60, 50, null, (v) => `programs wait for a processor ${v}% of the time`);
	above(sample.psi?.memSome10, 10, null, (v) => `programs wait for memory ${v}% of the time`);
	above(sample.psi?.memFull10, 5, 10, (v) => `everything stalls on memory ${v}% of the time`);
	above(sample.psi?.ioFull10, 30, 60, (v) => `everything stalls on the disk ${v}% of the time`);
	const w = sample.workers;
	if (w?.memoryHighMb) above((100 * w.memoryMb) / w.memoryHighMb, 90, null, (v) => `agents use ${Math.round(v)}% of their memory allowance`);

	const level = found.reduce<PressureLevel>((worst, f) => (RANK[f.level] > RANK[worst] ? f.level : worst), 'ok');
	return { level, reasons: found.filter((f) => f.level === level).map((f) => f.reason), relievable: found.some((f) => f.relievable) };
}

export class PressureGauge {
	level: PressureLevel = 'ok';
	reasons: string[] = [];
	private calmSince: number | null = null;
	private strainedSince: number | null = null;

	/** Returns true when the level changed. */
	update(sample: HostSample, settings: ResourceSettings, now = sample.at): boolean {
		const current = assess(sample, settings);
		this.strainedSince = current.relievable ? (this.strainedSince ?? now) : null;
		const before = this.level;
		if (RANK[current.level] >= RANK[this.level]) {
			this.level = current.level;
			this.calmSince = null;
			if (current.reasons.length || current.level === 'ok') this.reasons = current.reasons;
			return before !== this.level;
		}
		// Lower only after the stricter thresholds were met for the whole quiet period.
		const strict = assess(sample, settings, 1.2);
		if (RANK[strict.level] >= RANK[this.level]) {
			this.calmSince = null;
			this.reasons = strict.reasons;
			return false;
		}
		this.calmSince ??= now;
		if (now - this.calmSince < settings.cooldownSeconds * 1000) {
			this.reasons = ['pressure has eased; waiting to be sure it stays that way'];
			return false;
		}
		this.level = strict.level;
		this.reasons = strict.reasons;
		this.calmSince = null;
		return true;
	}

	/** How long something that stopping an agent could relieve has been critical. */
	strainedFor(now = Date.now()): number | null {
		return this.strainedSince === null ? null : now - this.strainedSince;
	}
}
