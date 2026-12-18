#!/usr/bin/env node
/**
 * 嘴替 MCP Server —— stdio 入口。
 *
 * 接入方式（以 Claude Code / TRAE 的 MCP 配置为例）：
 *
 *   {
 *     "mcpServers": {
 *       "mouthpiece": {
 *         "command": "node",
 *         "args": ["<绝对路径>/packages/mcp-server/dist/index.js"]
 *       }
 *     }
 *   }
 *
 * 注意：本进程的 stdout 全部交给 MCP 协议，任何调试输出必须走 stderr。
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server';
import { nodeProcessRunner } from './node-runner';

async function main(): Promise<void> {
  const server = createServer({ runner: nodeProcessRunner });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // 只写 stderr：stdout 被 JSON-RPC 占用
  console.error('[mouthpiece-mcp] ready on stdio');
}

main().catch((error) => {
  console.error('[mouthpiece-mcp] fatal', error);
  process.exit(1);
});
