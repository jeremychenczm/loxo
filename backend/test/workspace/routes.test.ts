import type { Router } from 'express';
import { describe, expect, it } from 'vitest';
import { API_MOUNTS } from '../../src/http/app';
import { workspaceGuard } from '../../src/modules/workspace/guard';
import { WORKSPACE_ROUTE_RULES } from '../../src/modules/workspace/policy';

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

describe('route registry', () => {
  const routes = API_MOUNTS.flatMap(([prefix, router]) => routesOf(prefix, router as Router));

  it('has a rule for every route, and no rule for a route the app does not serve', () => {
    const served = routes.map((route) => route.key).sort();
    expect(served.length).toBeGreaterThan(20);
    expect(served.filter((key) => !Object.hasOwn(WORKSPACE_ROUTE_RULES, key))).toEqual([]);
    expect(Object.keys(WORKSPACE_ROUTE_RULES).filter((key) => !served.includes(key))).toEqual([]);
  });

  it('puts every route behind the guard', () => {
    expect(routes.filter((route) => !route.guarded).map((route) => route.key)).toEqual([]);
  });
});
