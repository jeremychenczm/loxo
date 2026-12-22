import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface GitHttpServer {
  /** `http://127.0.0.1:<port>`; a repository at `<root>/<name>` is served at `<origin>/<name>`. */
  origin: string;
  /** Every Authorization header received, in order; empty strings for requests without one. */
  authorizations: string[];
  close(): Promise<void>;
}

export interface GitHttpServerOptions {
  /** Directory holding the bare repositories. */
  projectRoot: string;
  /** Repositories (first path segment) that need Basic auth, mapped to the password they accept. */
  protectedRepos?: Record<string, string>;
  /** Repositories (first path segment) answered with a permanent redirect to this base URL. */
  redirects?: Record<string, string>;
}

function passwordOf(header: string | undefined): string | null {
  const match = /^Basic (.+)$/i.exec(header ?? '');
  if (!match) return null;
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon === -1 ? null : decoded.slice(colon + 1);
}

/** Splits CGI output into status, headers and the start of the body. */
function parseCgiHead(head: string): { status: number; headers: Array<[string, string]> } {
  let status = 200;
  const headers: Array<[string, string]> = [];
  for (const entry of head.split(/\r?\n/)) {
    const colon = entry.indexOf(':');
    if (colon === -1) continue;
    const name = entry.slice(0, colon).trim();
    const value = entry.slice(colon + 1).trim();
    if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]) || 200;
    else headers.push([name, value]);
  }
  return { status, headers };
}

/** Smart-HTTP git server on localhost that runs `git http-backend` as a CGI per request. */
export async function startGitHttpServer(options: GitHttpServerOptions): Promise<GitHttpServer> {
  const authorizations: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    authorizations.push(req.headers.authorization ?? '');
    const repo = url.pathname.split('/')[1] ?? '';
    const redirect = options.redirects?.[repo];
    if (redirect !== undefined) {
      const rest = url.pathname.slice(repo.length + 1);
      res.writeHead(301, { Location: `${redirect}${rest}${url.search}` }).end();
      return;
    }
    const required = options.protectedRepos?.[repo];
    if (required !== undefined && passwordOf(req.headers.authorization) !== required) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' }).end();
      return;
    }

    const child = spawn('git', ['http-backend'], {
      windowsHide: true,
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: options.projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method ?? 'GET',
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.replace(/^\?/, ''),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_ADDR: '127.0.0.1',
        REMOTE_USER: required !== undefined ? 'token' : '',
        HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
        HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
      },
    });
    req.pipe(child.stdin);
    child.stdin.on('error', () => {});

    let buffered = Buffer.alloc(0);
    let headSent = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (headSent) {
        res.write(chunk);
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      const text = buffered.toString('latin1');
      const end = text.search(/\r?\n\r?\n/);
      if (end === -1) return;
      const separator = /\r?\n\r?\n/.exec(text.slice(end))![0].length;
      const { status, headers } = parseCgiHead(text.slice(0, end));
      res.statusCode = status;
      for (const [name, value] of headers) res.setHeader(name, value);
      headSent = true;
      res.write(buffered.subarray(end + separator));
    });
    child.on('close', () => {
      if (!headSent) res.statusCode = 500;
      res.end();
    });
    child.on('error', () => {
      res.statusCode = 500;
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    authorizations,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
