import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

vi.unmock("node:fs");

const cli = fileURLToPath(new URL("../../../cli/dist/cli.js", import.meta.url));
const monitor = new URL("../../dist/index.js", import.meta.url).href;

function isAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

// PM2 uses shared, fixed pipe names on Windows, even with a private PM2_HOME.
it.skipIf(process.platform === "win32")(
	"starts stopped apps again without replacing the persistent controller",
	{ timeout: 30_000 },
	async () => {
		const cwd = mkdtempSync(join(tmpdir(), "lp-mon-"));
		const script = join(cwd, "app.sh");
		const app = join(cwd, "app.pid");
		const controller = join(cwd, ".launchpad/launchpad.pid");
		const config = join(cwd, "launchpad.config.mjs");
		const pid = (path: string) => Number(readFileSync(path, "utf8"));
		const run = (...args: string[]) =>
			execFileSync(process.execPath, [cli, ...args, "--config", config], {
				cwd,
				env: { PATH: process.env.PATH, HOME: cwd, PM2_HOME: join(cwd, "pm2"), NO_COLOR: "1" },
				stdio: "pipe",
				encoding: "utf8",
				timeout: 10_000,
			});

		try {
			writeFileSync(
				script,
				'#!/bin/sh\necho $$ > "$(dirname "$0")/app.pid"\nexec /bin/sleep 60\n',
				{ mode: 0o755 },
			);
			writeFileSync(
				config,
				`import { monitor } from ${JSON.stringify(monitor)};
export default {
	plugins: [monitor({
		windowsApi: { debounceDelay: 0 },
		apps: [{ pm2: { name: "reconnect", interpreter: "none", script: ${JSON.stringify(script)} } }],
	})],
	workflows: { start: [{ type: "monitor.connect" }, { type: "monitor.start" }] },
};`,
			);
			run("start", "--detach");
			const controllerPid = pid(controller);
			await vi.waitFor(() => expect(isAlive(pid(app))).toBe(true));
			const firstPid = pid(app);
			expect(run("status")).toContain(`reconnect: online (PID: ${firstPid})`);

			run("monitor", "start");
			expect(run("status")).toContain(`reconnect: online (PID: ${firstPid})`);
			expect(isAlive(firstPid)).toBe(true);

			run("monitor", "stop");
			await vi.waitFor(() => expect(isAlive(firstPid)).toBe(false));
			expect(isAlive(controllerPid)).toBe(true);
			run("monitor", "start");
			await vi.waitFor(() => expect(isAlive(pid(app))).toBe(true));
			const secondPid = pid(app);
			expect(secondPid).not.toBe(firstPid);
			expect(pid(controller)).toBe(controllerPid);
			expect(isAlive(controllerPid)).toBe(true);
			expect(run("status")).toContain(`reconnect: online (PID: ${secondPid})`);

			run("stop");
			await vi.waitFor(() => {
				expect(isAlive(controllerPid)).toBe(false);
				expect(isAlive(secondPid)).toBe(false);
			});
		} finally {
			for (const path of [controller, app]) {
				if (!existsSync(path)) continue;
				const remaining = pid(path);
				if (isAlive(remaining)) process.kill(remaining, "SIGKILL");
			}
			rmSync(cwd, { recursive: true, force: true });
		}
	},
);
