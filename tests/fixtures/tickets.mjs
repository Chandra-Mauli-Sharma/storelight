// A small MCP server for the tests of Ask AI.
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'

serveStdio(() => {
  const server = new McpServer({ name: 'tickets', version: '1.0.0' })
  server.registerTool('add_ticket', { description: 'Add a ticket', inputSchema: z.object({ title: z.string() }) }, ({ title }) => ({ content: [{ type: 'text', text: `Added ${title}` }] }))
  return server
})
