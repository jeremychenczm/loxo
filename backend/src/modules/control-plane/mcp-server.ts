import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { HttpError } from '../../http/errors';
import { explorationShape, planReviewShape, planShape, signOffShape, triageShape, verificationShape } from '../workshop/reports';
import { authorizeTool } from '../access/access.service';
import { describeTool, toolsForRun, type ControlPlaneTool } from './names';
import {
  askBlocker,
  commentOnTask,
  getTaskSnapshot,
  resolveRunContext,
  submitDispatchReport,
  submitResult,
  type RunToolContext,
} from './tools';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function text(payload: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
  };
}

/**
 * Every call passes the access policy for its tool first. Domain rejections
 * (illegal transition, bad input) surface as tool errors, not protocol errors.
 */
async function guarded(ctx: RunToolContext, tool: ControlPlaneTool, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    authorizeTool(ctx.run, ctx.phase ?? null, tool);
    return await fn();
  } catch (error) {
    if (error instanceof HttpError) {
      return { isError: true, content: [{ type: 'text', text: `${error.code}: ${error.message}` }] };
    }
    throw error;
  }
}

/** Registers exactly the tools toolsForRun offers the run, in that order. */
function buildControlPlaneServer(ctx: RunToolContext): McpServer {
  const server = new McpServer({ name: 'swarmdev-control-plane', version: '1.0.0' });
  const workshop = ctx.run.dispatchId !== null;

  for (const tool of toolsForRun(ctx.run, ctx.phase ?? null)) {
    const description = describeTool(tool, workshop);
    switch (tool) {
      case 'get_task':
        server.registerTool(tool, { description, inputSchema: {} }, async () =>
          guarded(ctx, tool, async () => text(await getTaskSnapshot(ctx)))
        );
        break;
      case 'comment_on_task':
        server.registerTool(tool, { description, inputSchema: { body: z.string().min(1).max(20000) } }, async ({ body }) =>
          guarded(ctx, tool, async () => {
            await commentOnTask(ctx, body);
            return text('Comment posted');
          })
        );
        break;
      case 'ask_blocker':
        server.registerTool(tool, { description, inputSchema: { question: z.string().min(1).max(4000) } }, async ({ question }) =>
          guarded(ctx, tool, async () => {
            const task = await askBlocker(ctx, question);
            return text({ status: task.status });
          })
        );
        break;
      case 'submit_result':
        server.registerTool(
          tool,
          { description, inputSchema: { summary: z.string().min(1).max(20000), outcome: z.enum(['done', 'blocked']).optional() } },
          async ({ summary, outcome }) =>
            guarded(ctx, tool, async () => {
              const task = await submitResult(ctx, summary, outcome);
              return text({ status: task.status });
            })
        );
        break;
      case 'submit_exploration':
        server.registerTool(tool, { description, inputSchema: explorationShape }, async (args) =>
          guarded(ctx, tool, async () => text(await submitDispatchReport(ctx, tool, args)))
        );
        break;
      case 'submit_plan':
        server.registerTool(tool, { description, inputSchema: planShape }, async (args) =>
          guarded(ctx, tool, async () => text(await submitDispatchReport(ctx, tool, args)))
        );
        break;
      case 'submit_plan_review':
        server.registerTool(tool, { description, inputSchema: planReviewShape }, async (args) =>
          guarded(ctx, tool, async () => text(await submitDispatchReport(ctx, tool, args)))
        );
        break;
      case 'submit_verification':
        server.registerTool(tool, { description, inputSchema: verificationShape }, async (args) =>
          guarded(ctx, tool, async () => text(await submitDispatchReport(ctx, tool, args)))
        );
        break;
      case 'submit_triage':
        server.registerTool(tool, { description, inputSchema: triageShape }, async (args) =>
          guarded(ctx, tool, async () => text(await submitDispatchReport(ctx, tool, args)))
        );
        break;
      case 'submit_sign_off':
        server.registerTool(tool, { description, inputSchema: signOffShape }, async (args) =>
          guarded(ctx, tool, async () => text(await submitDispatchReport(ctx, tool, args)))
        );
        break;
    }
  }
  return server;
}

/**
 * Stateless MCP endpoint: every POST authenticates the per-run token and gets
 * a fresh server bound to that run's scope, so token revocation (run settled)
 * takes effect on the next call.
 */
export async function handleMcpRequest(req: Request, res: Response): Promise<void> {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';

  let ctx: RunToolContext;
  try {
    ctx = await resolveRunContext(token);
  } catch (error) {
    const message = error instanceof HttpError ? error.message : 'Unauthorized';
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
    return;
  }

  const server = buildControlPlaneServer(ctx);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
