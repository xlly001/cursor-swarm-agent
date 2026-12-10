/**
 * The payload builders live in the core package, so the DSH tools, the MCP
 * server and the CLI all put byte-identical batches on the wire. Loaded lazily:
 * the installed package wins, the repo layout is the fallback for development.
 */
let cached = null;

export async function loadOps() {
  if (cached) return cached;
  try {
    cached = await import('cursor-swarm-agent/ops');
  } catch {
    cached = await import('../../../cli/ops.mjs');
  }
  return cached;
}
