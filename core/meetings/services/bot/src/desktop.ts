/**
 * The display and the sound server, for a bot that was started without them. The entrypoint brings them
 * up before the worker whenever the bot is known to need them; this asks the same script for them later.
 */
import { spawn } from 'node:child_process';

/** The script that started this worker; set by itself. */
export const ENTRYPOINT_ENV = 'BOT_ENTRYPOINT';
const START_TIMEOUT_MS = 20_000;

export function startDesktop(env: NodeJS.ProcessEnv): Promise<void> {
  const entrypoint = env[ENTRYPOINT_ENV];
  if (!entrypoint) return Promise.reject(new Error(`no display: ${ENTRYPOINT_ENV} is not set`));
  return new Promise((resolve, reject) => {
    // Its output goes nowhere: the display outlives the script and would hold a pipe open.
    const child = spawn('bash', [entrypoint, 'desktop'], { env, stdio: 'ignore', timeout: START_TIMEOUT_MS });
    child.on('error', reject);
    child.on('exit', (code) => { if (code === 0) resolve(); else reject(new Error(`no display: the desktop script ended with ${code}`)); });
  });
}
