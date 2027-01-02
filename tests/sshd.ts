import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { until } from './helpers.ts';

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createServer().listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});

/** A throwaway OpenSSH server on loopback with its own keys; system SSH settings are untouched. */
export async function startSshd(dir: string) {
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, 0o700);
	const keygen = (name: string) => execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)]);
	keygen('host_key');
	keygen('client_key');
	copyFileSync(join(dir, 'client_key.pub'), join(dir, 'authorized_keys'));
	const port = await freePort();
	writeFileSync(
		join(dir, 'sshd_config'),
		[
			`Port ${port}`,
			'ListenAddress 127.0.0.1',
			`HostKey "${join(dir, 'host_key')}"`,
			`AuthorizedKeysFile "${join(dir, 'authorized_keys')}"`,
			`PidFile "${join(dir, 'sshd.pid')}"`,
			'PasswordAuthentication no',
			'KbdInteractiveAuthentication no',
			'UsePAM no',
			'StrictModes no',
			'Subsystem sftp internal-sftp'
		]
			.concat('')
			.join('\n')
	);
	const child = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] });
	let log = '';
	child.stderr.on('data', (d) => (log += d));
	await until(
		() =>
			new Promise<boolean>((resolve) => {
				const socket = connect(port, '127.0.0.1', () => {
					socket.destroy();
					resolve(true);
				});
				socket.on('error', () => resolve(false));
			}),
		10_000,
		`sshd to listen (${log})`
	);
	return {
		port,
		// The system's own lookup: a Node from Nix cannot see directory (SSSD, LDAP) accounts.
		username: execFileSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).trim(),
		identityFile: join(dir, 'client_key'),
		log: () => log,
		stop: () => child.kill('SIGTERM')
	};
}
