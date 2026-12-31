'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Segmented } from '@/components/ui/Controls';
import { errorMessage } from '@/lib/error-copy';
import { timeUntil } from '@/lib/time';
import { createConnectCode } from '@/lib/workspace/api';
import { CLIENT_LABELS } from '@/lib/workspace/overview';
import type { AgentClient, ConnectCode, Connection, Project } from '@/lib/workspace/types';
import { FormError } from './parts';
import { useWorkspace } from './WorkspaceData';

const CLIENT_OPTIONS = (Object.keys(CLIENT_LABELS) as AgentClient[]).map((client) => ({ value: client, label: CLIENT_LABELS[client] }));

interface IssuedCode {
  code: ConnectCode;
  /** The viewer's connections when the code was made; a new one means the code was used. */
  knownConnections: Set<string>;
}

/** One code per project for this tab, so moving between pages does not mint a code each time. */
const issued = new Map<string, IssuedCode>();

const ownConnectionIds = (connections: Connection[], viewerId: string | null) =>
  connections.filter((connection) => connection.owner.userId === viewerId).map((connection) => connection.id);

function CommandLine({ code, command }: { code: ConnectCode; command: string }) {
  const [copied, setCopied] = useState(false);
  const [before, after] = command.split(code.code);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="mt-3 flex items-center gap-2.5 rounded-[11px] bg-[#F7F7F7] py-2 pl-3.5 pr-2 shadow-[inset_0_0_0_1px_#ECECEC]">
      <code className="min-w-0 flex-1 break-words font-mono text-[13px] leading-5">
        {after === undefined ? (
          command
        ) : (
          <>
            {before}
            <b className="font-medium text-accent-ink">{code.code}</b>
            {after}
          </>
        )}
      </code>
      <Button size="sm" onClick={() => void copy()} icon={copied ? <Check size={14} /> : <Copy size={14} />}>
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

/**
 * The command a member runs in their checkout to connect an agent. The code
 * is minted when the block first shows and again on request. The command
 * appears once the member picks the agent, and names it, so the CLI never guesses.
 */
export function ConnectBlock({ project, connections, intro }: { project: Project; connections: Connection[]; intro?: boolean }) {
  const { viewerId } = useWorkspace();
  const [current, setCurrent] = useState<IssuedCode | null>(() => issued.get(project.id) ?? null);
  const [client, setClient] = useState<AgentClient | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const minted = useRef(false);

  const mint = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const code = await createConnectCode(project.id);
      const next = { code, knownConnections: new Set(ownConnectionIds(connections, viewerId)) };
      issued.set(project.id, next);
      setCurrent(next);
      setNow(Date.now());
    } catch (err) {
      setError(errorMessage(err, 'Could not create a code. Try again.'));
    } finally {
      setBusy(false);
    }
  }, [project.id, connections, viewerId]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 20_000);
    return () => window.clearInterval(timer);
  }, []);

  const expiresIn = current ? timeUntil(current.code.expiresAt, now) : null;
  const used = !!current && ownConnectionIds(connections, viewerId).some((id) => !current.knownConnections.has(id));
  const usable = !!current && !!expiresIn && !used;

  useEffect(() => {
    if (minted.current || usable) return;
    minted.current = true;
    if (!current) void mint();
  }, [current, usable, mint]);

  return (
    <div>
      {intro !== false && (
        <p className="max-w-[640px] text-ui text-fg-2">
          Run this in your checkout of <code className="font-mono text-[12.5px] text-fg">{project.repository}</code>. It only
          writes local settings that git ignores.
        </p>
      )}
      {current && usable && (
        <>
          <div className="mt-3 flex items-center gap-2.5">
            <span className="text-small text-fg-3">Agent</span>
            <Segmented label="Agent" options={CLIENT_OPTIONS} value={client} onChange={setClient} />
          </div>
          {client ? (
            <>
              <CommandLine code={current.code} command={`${current.code.command} --client ${client}`} />
              {client === 'codex' && (
                <p className="mt-2 text-[12.5px] leading-[18px] text-fg-2">
                  Run it in your main checkout or a separate clone. In a git worktree, Codex doesn&apos;t load Loxo&apos;s hooks.
                </p>
              )}
            </>
          ) : (
            <p className="mt-3 rounded-[11px] border border-dashed border-[#DADADA] px-3.5 py-[11px] text-[13px] text-fg-3">
              Pick Claude Code or Codex to get the command.
            </p>
          )}
        </>
      )}
      <p className="mt-2 text-[12.5px] text-fg-3">
        {current && usable
          ? `The code works once and expires ${expiresIn}. `
          : current && used
            ? 'Your agent connected with that code. '
            : current
              ? 'That code expired. '
              : busy
                ? 'Creating a code...'
                : null}
        {(current || error) && (
          <button
            type="button"
            onClick={() => void mint()}
            disabled={busy}
            className="font-medium text-accent-ink hover:underline disabled:opacity-50"
          >
            {busy ? 'Creating...' : 'Create a new code'}
          </button>
        )}
      </p>
      {error && <FormError>{error}</FormError>}
    </div>
  );
}
