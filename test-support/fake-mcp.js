// A small MCP server for the tests: node fake-mcp.js
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'fake', version: '1.0.0' });
let running = 0;
let most = 0;
let calls = 0;
const text = (s) => ({ content: [{ type: 'text', text: String(s) }] });
server.registerTool('add_cube', { description: 'Add a cube to the scene. More words nobody needs.', inputSchema: { name: z.string(), size: z.number().optional(), at: z.array(z.number()).optional() } }, async ({ name, size = 1 }) => text(`cube ${name} (${size}), call ${++calls}, key ${process.env.FAKE_KEY || 'none'}`));
server.registerTool('slow', { inputSchema: { ms: z.number() } }, async ({ ms }) => {
  most = Math.max(most, ++running);
  await new Promise((r) => setTimeout(r, ms));
  running--;
  return text(`most at once: ${most}`);
});
server.registerTool('screenshot', { description: 'Picture of the scene.' }, async () => ({ content: [{ type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', mimeType: 'image/png' }] }));
server.registerTool('exit', {}, async () => process.exit(1));
await server.connect(new StdioServerTransport());
