import { describe, expect, it } from 'vitest';
import type { HostSample } from '../../shared/resources.ts';
import { assess, PressureGauge } from '../../server/resources/pressure.ts';
import { parseCpu, parseMeminfo, parsePressure } from '../../server/resources/sample.ts';
import { defaults } from '../../server/resources/settings.ts';

const settings = { ...defaults(16_000), cooldownSeconds: 60 };
const calm: HostSample = {
	at: 0, cpus: 8, cpuPercent: 20, load1: 1, memTotalMb: 16_000, memAvailableMb: 9000, diskTotalMb: 100_000, diskFreeMb: 50_000,
	psi: { cpuSome60: 0, memSome10: 0, memFull10: 0, ioFull10: 0 }, workers: null
};
const low = { ...calm, memAvailableMb: 1000 };

describe('kernel files', () => {
	it('reads memory, processor time and pressure', () => {
		expect(parseMeminfo('MemTotal:       16384000 kB\nMemFree: 1 kB\nMemAvailable:    8192000 kB\n')).toEqual({ totalMb: 16000, availableMb: 8000 });
		expect(parseMeminfo('nothing')).toBeNull();
		// user nice system idle iowait irq softirq steal
		expect(parseCpu('cpu  100 0 50 800 40 0 10 0 0 0\ncpu0 1 1 1 1 1')).toEqual({ busy: 160, total: 1000 });
		const text = 'some avg10=3.11 avg60=2.36 avg300=2.73 total=92\nfull avg10=0.50 avg60=0.10 avg300=0.00 total=1';
		expect(parsePressure(text, 'some', 'avg60')).toBe(2.36);
		expect(parsePressure(text, 'full', 'avg10')).toBe(0.5);
	});
});

describe('pressure', () => {
	it('names what is short, and knows what stopping an agent can relieve', () => {
		expect(assess(calm, settings)).toEqual({ level: 'ok', reasons: [], relievable: false });
		expect(assess(low, settings)).toMatchObject({ level: 'critical', relievable: true });
		expect(assess({ ...calm, diskFreeMb: 12_000 }, settings).level).toBe('elevated');
		expect(assess({ ...calm, diskFreeMb: 7000 }, settings)).toMatchObject({ level: 'critical', relievable: false });
		expect(assess({ ...calm, diskFreeMb: 3000 }, settings)).toMatchObject({ level: 'critical', relievable: true });
		expect(assess({ ...calm, psi: { ...calm.psi!, ioFull10: 70 } }, settings).level).toBe('critical');
		expect(assess({ ...calm, psi: null, diskTotalMb: null, diskFreeMb: null, cpuPercent: null }, settings).level).toBe('ok');
	});

	it('rises at once, and falls only after a margin and a quiet period', () => {
		const gauge = new PressureGauge();
		expect(gauge.update(low, settings, 0)).toBe(true);
		expect(gauge.level).toBe('critical');
		gauge.update(calm, settings, 10_000);
		gauge.update(calm, settings, 60_000);
		expect(gauge.level).toBe('critical');
		expect(gauge.update(calm, settings, 71_000)).toBe(true);
		expect(gauge.level).toBe('ok');
	});

	it('does not oscillate while a value hovers around its threshold', () => {
		const gauge = new PressureGauge();
		let changes = 0;
		for (let i = 0; i < 200; i++) {
			const memAvailableMb = settings.minAvailableMb + (i % 2 ? 100 : -100);
			if (gauge.update({ ...calm, memAvailableMb }, settings, i * 10_000)) changes++;
		}
		expect(changes).toBe(1);
		expect(gauge.level).toBe('critical');
	});
});
