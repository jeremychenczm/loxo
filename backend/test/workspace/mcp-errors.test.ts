import { beforeAll, describe, expect, it, vi } from 'vitest';
import { listWorks } from '../../src/modules/workspace/works.service';
import { addMember, connectAgent, createProject, mcp, signUp, type TestConnection } from './support';

vi.mock('../../src/modules/workspace/works.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/workspace/works.service')>();
  return { ...actual, listWorks: vi.fn(actual.listWorks) };
});

let agent: TestConnection;

beforeAll(async () => {
  const [owner, writer] = await Promise.all([signUp('owner'), signUp('writer')]);
  const project = await createProject(owner);
  await addMember(project, owner, writer, 'write');
  agent = await connectAgent(project, writer);
});

describe('a tool that fails unexpectedly', () => {
  it('tells the agent to try again without passing on what went wrong inside', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(listWorks).mockRejectedValueOnce(
      new Error('Failed query: select "token_hash" from "agent_connections"\nparams: secret')
    );

    const res = await mcp(agent.token, 'tools/call', { name: 'loxo_space', arguments: {} });
    expect(res.status).toBe(200);
    expect(res.body.result).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'internal_error: Loxo could not complete this call. Try again in a moment.' }],
    });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();

    const retried = await mcp(agent.token, 'tools/call', { name: 'loxo_space', arguments: {} });
    expect(retried.body.result.isError).toBeFalsy();
  });
});
