// Reads a few small kernel files. Nothing here starts a process on this computer.

import { readFile, statfs } from 'node:fs/promises';
import { availableParallelism, freemem, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import type { HostSample } from '../../shared/resources.ts';
import type { Host } from '../hosts/types.ts';

const MB = 1048576;
const read = (path: string) => readFile(path, 'utf8').catch(() => '');

export function parseMeminfo(text: string): { totalMb: number; availableMb: number } | null {
	const kb = (name: string) => Number(text.match(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm'))?.[1] ?? NaN);
	const total = kb('MemTotal');
	const available = kb('MemAvailable');
	return Number.isFinite(total) && Number.isFinite(available) ? { totalMb: Math.round(total / 1024), availableMb: Math.round(available / 1024) } : null;
}

/** One average from a /proc/pressure file, for example ('full', 'avg10'). */
export function parsePressure(text: string, line: 'some' | 'full', average: 'avg10' | 'avg60'): number {
	return Number(text.match(new RegExp(`^${line} .*?${average}=([\\d.]+)`, 'm'))?.[1] ?? 0);
}

/** Busy and total time since boot. Waiting for a disk is not busy. */
export function parseCpu(text: string): { busy: number; total: number } | null {
	const numbers = text.match(/^cpu\s+(.+)$/m)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
	if (!numbers || numbers.length < 5) return null;
	const total = numbers.reduce((a, b) => a + b, 0);
	return { total, busy: total - numbers[3] - numbers[4] };
}

const pressure = (cpu: string, memory: string, io: string): HostSample['psi'] =>
	cpu || memory || io
		? {
				cpuSome60: parsePressure(cpu, 'some', 'avg60'),
				memSome10: parsePressure(memory, 'some', 'avg10'),
				memFull10: parsePressure(memory, 'full', 'avg10'),
				ioFull10: parsePressure(io, 'full', 'avg10')
			}
		: null;

/** Percentages need two readings, so the previous one is remembered. */
export class LocalSampler {
	private cpu: { busy: number; total: number } | null = null;
	private group: { usec: number; at: number } | null = null;

	constructor(private disk: string) {}

	async read(groupPath: string | null): Promise<HostSample> {
		const [stat, meminfo, cpuPsi, memPsi, ioPsi, disk, workers] = await Promise.all([
			read('/proc/stat'),
			read('/proc/meminfo'),
			read('/proc/pressure/cpu'),
			read('/proc/pressure/memory'),
			read('/proc/pressure/io'),
			statfs(this.disk).catch(() => null),
			groupPath ? this.workers(groupPath) : null
		]);
		const cpu = parseCpu(stat);
		const before = this.cpu;
		this.cpu = cpu;
		const memory = parseMeminfo(meminfo) ?? { totalMb: Math.round(totalmem() / MB), availableMb: Math.round(freemem() / MB) };
		return {
			at: Date.now(),
			cpus: availableParallelism(),
			cpuPercent: cpu && before && cpu.total > before.total ? Math.round((100 * (cpu.busy - before.busy)) / (cpu.total - before.total)) : null,
			load1: loadavg()[0],
			memTotalMb: memory.totalMb,
			memAvailableMb: memory.availableMb,
			diskTotalMb: disk ? Math.round((disk.blocks * disk.bsize) / MB) : null,
			diskFreeMb: disk ? Math.round((disk.bavail * disk.bsize) / MB) : null,
			psi: pressure(cpuPsi, memPsi, ioPsi),
			workers
		};
	}

	private async workers(path: string): Promise<HostSample['workers']> {
		const [current, high, max, stat, pids, cpu] = await Promise.all(
			['memory.current', 'memory.high', 'memory.max', 'memory.stat', 'pids.current', 'cpu.stat'].map((name) => read(join(path, name)))
		);
		// The cgroup only exists while something runs in it.
		if (!current) return null;
		const limit = (text: string) => (/^\d+/.test(text) ? Math.round(Number(text) / MB) : null);
		// File cache is given back on demand, so it does not count as used.
		const cache = ['active_file', 'inactive_file'].reduce((sum, name) => sum + Number(stat.match(new RegExp(`^${name} (\\d+)`, 'm'))?.[1] ?? 0), 0);
		const usec = Number(cpu.match(/^usage_usec (\d+)/m)?.[1] ?? NaN);
		const now = Date.now();
		const before = this.group;
		this.group = Number.isFinite(usec) ? { usec, at: now } : null;
		const spent = before && Number.isFinite(usec) && now > before.at && usec >= before.usec ? (usec - before.usec) / 1000 / (now - before.at) : null;
		return {
			cpuPercent: spent === null ? null : Math.round((100 * spent) / availableParallelism()),
			memoryMb: Math.round(Math.max(0, Number(current) - cache) / MB),
			memoryHighMb: limit(high),
			memoryMaxMb: limit(max),
			processes: Number(pids) || 0
		};
	}
}

const REMOTE = `
echo "cpus $(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
echo "load $(cut -d' ' -f1 /proc/loadavg 2>/dev/null)"
grep -E '^Mem(Total|Available):' /proc/meminfo 2>/dev/null
df -Pk "$1" 2>/dev/null | awk 'NR==2{print "disk",$2,$4}'
for k in cpu memory io; do echo "== $k"; cat "/proc/pressure/$k" 2>/dev/null; done; true`;

/** One short command over the connection that is already open. Null when it cannot tell. */
export async function remoteSample(host: Host): Promise<HostSample | null> {
	const { stdout } = await host.exec(['sh', '-c', REMOTE, 'sh', host.machine.defaultCwd], { timeoutMs: 10_000 });
	const memory = parseMeminfo(stdout);
	if (!memory) return null;
	const [cpu = '', mem = '', io = ''] = stdout.split(/^== \w+$/m).slice(1).map((part) => part.trim());
	const disk = stdout.match(/^disk (\d+) (\d+)$/m);
	return {
		at: Date.now(),
		cpus: Number(stdout.match(/^cpus (\d+)/m)?.[1] ?? 1),
		cpuPercent: null,
		load1: Number(stdout.match(/^load ([\d.]+)/m)?.[1] ?? NaN) || null,
		memTotalMb: memory.totalMb,
		memAvailableMb: memory.availableMb,
		diskTotalMb: disk ? Math.round(Number(disk[1]) / 1024) : null,
		diskFreeMb: disk ? Math.round(Number(disk[2]) / 1024) : null,
		psi: pressure(cpu, mem, io),
		workers: null
	};
}
