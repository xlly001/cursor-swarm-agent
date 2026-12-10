/**
 * dsh-cursor-swarm — a DeepSeek Harness plugin.
 *
 * DSH is "everything is a plugin": this module exports the three things the
 * Cordis kernel looks for — an identity, the services it depends on, and an
 * `apply` that registers capabilities on the context.
 *
 *   dsh plugin --profile web add dsh-cursor-swarm
 *
 * On load it registers nine tools on `ctx.tools`. The first tool call starts the
 * local cursor-swarm service (a child process) if nothing answers on the
 * configured port; unmounting the plugin shuts that child down again.
 */
import { CONFIG, playgroundUrl, shutdown } from './lib/service.js';
import { tools } from './lib/tools.js';

/** Package-level identity. */
export const name = 'cursor-swarm';

/** Wait until the tool registry is ready, then register into it. */
export const inject = ['tools'];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  // Reversible by construction: the kernel disposes what we register, and the
  // service we spawned must not outlive the plugin that spawned it.
  ctx.effect(() => () => {
    shutdown();
  });

  for (const tool of tools) {
    ctx.tools.register(tool);
  }

  if (CONFIG.debug) {
    console.error(`[cursor-swarm] registered ${tools.length} tools · page ${playgroundUrl()}`);
  }
}

export { tools };
export { playgroundUrl } from './lib/service.js';
