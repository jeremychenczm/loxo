import type { Router } from 'express';
import { describe, expect, it } from 'vitest';
import { WORKSPACE_API_MOUNTS } from '../../src/http/app';
import { ROUTE_RULES } from '../../src/modules/access/policy';
import { workspaceGuard } from '../../src/modules/workspace/guard';
import { WORKSPACE_ROUTE_RULES } from '../../src/modules/workspace/policy';
import { workspaceRouter } from '../../src/modules/workspace/workspace.routes';

type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } };

function routesOf(prefix: string, router: Router): Array<{ key: string; guarded: boolean }> {
  return (router as unknown as { stack: Layer[] }).stack.flatMap((layer) => {
    const route = layer.route;
    if (!route) return [];
    const guarded = route.stack.some((entry) => entry.handle === workspaceGuard);
    return Object.keys(route.methods).map((method) => ({
      key: `${method === '_all' ? 'ALL' : method.toUpperCase()} ${prefix}${route.path === '/' && prefix ? '' : route.path}`,
      guarded,
    }));
  });
}

describe('workspace route registry', () => {
  const workspaceRoutes = routesOf('/api/workspace', workspaceRouter);

  it('has a rule for every workspace route, and no rule for a route it does not serve', () => {
    const served = workspaceRoutes.map((route) => route.key).sort();
    expect(served.length).toBeGreaterThan(20);
    expect(served.filter((key) => !Object.hasOwn(WORKSPACE_ROUTE_RULES, key))).toEqual([]);
    expect(Object.keys(WORKSPACE_ROUTE_RULES).filter((key) => !served.includes(key))).toEqual([]);
  });

  it('puts every workspace route behind the workspace guard', () => {
    expect(workspaceRoutes.filter((route) => !route.guarded).map((route) => route.key)).toEqual([]);
  });

  it('covers the other routers workspace mode serves with the shared access policy', () => {
    const others = WORKSPACE_API_MOUNTS.filter(([, router]) => router !== workspaceRouter).flatMap(([prefix, router]) =>
      routesOf(prefix, router as Router).map((route) => route.key)
    );
    expect(others.length).toBeGreaterThan(0);
    expect(others.filter((key) => !Object.hasOwn(ROUTE_RULES, key))).toEqual([]);
  });
});
