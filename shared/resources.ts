// What the resource guard reports and what can be configured, shared with the interface.

export type PressureLevel = 'ok' | 'elevated' | 'critical';

/** Numbers that could not be read are null; they are never reported as zero. */
export interface HostSample {
	at: number;
	cpus: number;
	cpuPercent: number | null;
	load1: number | null;
	memTotalMb: number;
	memAvailableMb: number;
	diskTotalMb: number | null;
	diskFreeMb: number | null;
	/** Linux pressure stall information, in percent of time. */
	psi: { cpuSome60: number; memSome10: number; memFull10: number; ioFull10: number } | null;
	/** The cgroup that holds every local agent. Null while it is empty or not in use. */
	workers: { cpuPercent: number | null; memoryMb: number; memoryHighMb: number | null; memoryMaxMb: number | null; processes: number } | null;
}

export interface ProjectResources {
	/** Agents at once in this project; 0 uses the general limit. */
	maxConcurrent: number;
	/** Days that detailed history of finished tasks is kept; 0 uses the general setting. */
	keepDays: number;
	/** Deletes worktrees this many days after their changes were applied; 0 never does. */
	removeAppliedAfterDays: number;
	/** Computers allowed to take this project's work while this server is busy. */
	workers: { machineId: string; cwd: string }[];
}

export interface ResourceSettings {
	enabled: boolean;
	/** auto: isolate when possible. required: start nothing without isolation. */
	isolation: 'auto' | 'required' | 'off';
	allowDocker: boolean;
	/** Files and folders agents must not see, such as ~/.kube. */
	hiddenPaths: string[];
	/** Share of all processors, for every local agent together. */
	cpuPercent: number;
	cpuWeight: number;
	ioWeight: number;
	/** Disk bandwidth limit in MB/s; 0 is none. */
	ioMaxMbps: number;
	memoryHighMb: number;
	memoryMaxMb: number;
	swapMaxMb: number;
	jobMemoryMaxMb: number;
	maxProcesses: number;
	jobMaxProcesses: number;
	maxGlobal: number;
	maxPerHost: number;
	maxPerProject: number;
	/** Memory set aside for an agent that is about to start. */
	reserveMb: number;
	/** Memory that always stays available to everything else. */
	minAvailableMb: number;
	diskElevatedPercent: number;
	diskCriticalPercent: number;
	/** How long the server must be calm before limits are relaxed. */
	cooldownSeconds: number;
	/** How long critical pressure must last before an agent is stopped. */
	shedAfterSeconds: number;
	maxSheds: number;
	backoffSeconds: number;
	keepDays: number;
	projects: Record<string, ProjectResources>;
}

export interface IsolationStatus {
	checkedAt: number | null;
	/** Agents run in their own cgroup with memory and process limits. */
	limits: boolean;
	/** CPU and disk limits need one administrator step; until then only priority and CPU affinity apply. */
	cpu: boolean;
	io: boolean;
	/** The Docker socket, the service manager and the cgroup tree are out of reach. */
	sandbox: boolean;
	/** This account can control Docker, which equals administrator access. */
	dockerReachable: boolean;
	problems: string[];
}

export interface Decision {
	at: number;
	kind: 'start' | 'wait' | 'place' | 'stop' | 'level' | 'cleanup' | 'problem';
	message: string;
	runId?: string;
	projectId?: string;
}

export interface WorkerHost {
	machineId: string;
	name: string;
	local: boolean;
	healthy: boolean | null;
	active: number;
	limit: number;
	providers: string[];
	sample: HostSample | null;
}

export interface ProjectUsage {
	projectId: string;
	worktreeMb: number;
	/** Worktrees of finished tasks, which can be deleted. */
	finished: { runId: string; title: string; mb: number; applied: boolean; endedAt: number }[];
	events: number;
}

export interface CleanupReport {
	at: number;
	removedRows: number;
	removedFolders: number;
	removedWorktrees: number;
	databaseMb: number;
	projects: ProjectUsage[];
	problems: string[];
}

export interface ResourceReport {
	active: boolean;
	level: PressureLevel;
	reasons: string[];
	sample: HostSample | null;
	isolation: IsolationStatus;
	running: number;
	waiting: { runId: string; title: string; reason: string }[];
	hosts: WorkerHost[];
	decisions: Decision[];
	failures: { at: number; runId: string | null; message: string }[];
	cleanup: CleanupReport | null;
	settings: ResourceSettings;
}
