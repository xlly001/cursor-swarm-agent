/**
 * Types for `cli/ops.mjs`. The runtime module is plain ESM so `mcp/server.mjs`
 * can import it under bare `node`; TypeScript consumers (`cli/swarm.ts`) read
 * this declaration instead.
 */

export type Lang = 'zh' | 'en';

export interface RequestOptions {
  /** Abort the request after this many ms. Default 15000. */
  timeoutMs?: number;
}

export interface ApplyResult {
  ok?: boolean;
  batchId?: string;
  ops?: number;
  clients?: number;
  broadcast?: boolean;
  [key: string]: unknown;
}

export interface HealthResult {
  ok?: boolean;
  port?: number;
  clients?: number;
  uptimeMs?: number;
  [key: string]: unknown;
}

export const DEFAULT_SERVER: string;

export function resolveServer(
  explicit?: string | null,
  env?: Record<string, string | undefined>,
): string;

export function postApply(
  server: string,
  body: Record<string, unknown>,
  options?: RequestOptions,
): Promise<ApplyResult>;

export function postViteOps(
  server: string,
  body: Record<string, unknown>,
  options?: RequestOptions,
): Promise<ApplyResult>;

export function getHealth(server: string, options?: RequestOptions): Promise<HealthResult>;

export function textPayload(input: {
  selector?: string;
  text?: string;
  before?: string;
  mode?: 'direct' | 'deep';
}): Record<string, unknown>;

export function stylePayload(input: {
  selector?: string;
  prop?: string;
  value?: string;
}): Record<string, unknown>;

export function deletePayload(input: { selector?: string; parent?: string }): Record<string, unknown>;

export function movePayload(input: {
  selector?: string;
  fromParent?: string;
  toParent?: string;
  toIndex?: string | number;
}): Record<string, unknown>;

export function reorderPayload(input: {
  parent?: string;
  order?: string | string[];
}): Record<string, unknown>;

export function defaultCardCopy(lang?: Lang): { title: string; body: string };

export function cardPayload(input: {
  parent?: string;
  title?: string;
  body?: string;
  id?: string;
  accent?: string;
  index?: string | number;
  lang?: Lang;
}): Record<string, unknown>;

export function buildCardHtml(input: {
  id: string;
  title: string;
  body: string;
  accent?: string;
}): string;

export function bridgePayload(input?: {
  selector?: string;
  target: string;
  prop: string;
  from?: number | string;
  to?: number | string;
  duration?: number | string;
  action?: 'tween' | 'set' | 'call';
  args?: unknown[] | string | number;
}): { ops: unknown[] };

export function demoPayload(lang?: Lang): { ops: unknown[] };

export function demoCardCopyPayload(lang?: Lang): { ops: unknown[] };

export function demoWavePayload(
  lang?: Lang,
  index?: number,
  options?: { bridge?: boolean },
): { ops: unknown[] };

export function demoDelay(payload: { ops?: unknown[] }, gap?: number): number;

export function filePayload(input: {
  file: string;
  before?: string;
  after?: string;
  beforeFile?: string;
  afterFile?: string;
  source?: string;
}): Promise<Record<string, unknown>>;

export function escapeHtml(value: string): string;

export function sanitizeColor(value: string): string;
