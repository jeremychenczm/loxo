import fs from 'node:fs';
import path from 'node:path';
import type express from 'express';
import { config } from '../config';

const PACKED_CLI = /^loxo-[0-9A-Za-z.]+-[0-9a-f]{10}\.tgz$/;

/** File name of the packed CLI this server hands out, or null when none was built. */
export function packedCli(): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(config.cliDir());
  } catch {
    return null;
  }
  return names.filter((name) => PACKED_CLI.test(name)).sort().at(-1) ?? null;
}

/**
 * Serves the packed CLI at /cli/<file>, so members install it with npx from
 * the server they connect to. The name changes with the contents, so a copy
 * never goes stale in a cache.
 */
export function serveCli(app: express.Express): void {
  app.get('/cli/:file', (req, res) => {
    const file = packedCli();
    if (!file || req.params.file !== file) {
      res.status(404).json({ code: 'not_found', message: 'No such file' });
      return;
    }
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.type('application/gzip');
    res.sendFile(path.join(config.cliDir(), file));
  });
}
