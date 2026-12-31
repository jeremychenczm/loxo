'use client';

import { useEffect, useState } from 'react';
import { Pause, Play, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { cx } from '@/lib/cx';
import { errorMessage } from '@/lib/error-copy';
import { atLeast } from '@/lib/members';
import { relativeTime } from '@/lib/time';
import { fetchConnectionRecord, revokeConnection, setConnectionPaused } from '@/lib/workspace/api';
import { agentLabel, canPropose, CLIENT_LABELS, hooksSilent } from '@/lib/workspace/overview';
import type { Connection, ConnectionRecord, Project, ProjectEvent } from '@/lib/workspace/types';
import { ConnectBlock } from './ConnectBlock';
import { AgentFace, ConnectionChip, Dialog, FormError, GroupHeading, PathCode } from './parts';
import { ProjectFrame } from './ProjectFrame';
import { useWorkspace, type ProjectData } from './WorkspaceData';

/** Where a connection stands, for the line under its name. */
function connectionMeta(connection: Connection): string {
  const name = connection.name ? `${connection.name}, ` : '';
  const changed = connection.statusChangedAt ? ` ${relativeTime(connection.statusChangedAt)}` : '';
  if (connection.status === 'revoked') return `${name}revoked ${relativeTime(connection.revokedAt ?? connection.createdAt)}`;
  if (connection.status === 'paused') return `${name}paused${connection.pausedOnComputer ? ' from its computer' : ''}${changed}`;
  if (connection.pausedOnComputer && changed) return `${name}resumed${changed}`;
  if (connection.lastActivityAt) return `${name}last activity ${relativeTime(connection.lastActivityAt)}`;
  return `${name}connected ${relativeTime(connection.createdAt)}, no activity yet`;
}

/** Resumed on the web while `loxo pause` still holds its computer quiet. */
function stillPausedNote(connection: Connection, own: boolean): string | null {
  if (connection.status !== 'active' || !connection.pausedOnComputer) return null;
  return own
    ? 'Still paused on its computer. Run loxo resume there to finish.'
    : `Still paused on its computer until ${connection.owner.username} runs loxo resume there.`;
}

/** What to do when an agent's hooks never reported, in the words of the person who has to act. */
function hooksAdvice(connection: Connection, own: boolean): string {
  const since = `No hook events since it connected ${relativeTime(connection.createdAt)}.`;
  const who = own ? 'You need' : `${connection.owner.username} needs`;
  return connection.client === 'codex'
    ? `${since} ${who} to start a Codex session in that checkout and trust Loxo's hooks when it asks, or with /hooks.`
    : `${since} ${who} to start a new Claude Code session in that checkout and accept its folder trust prompt.`;
}

function ConfirmRevoke({ connection, own, onClose, onDone }: { connection: Connection; own: boolean; onClose: () => void; onDone: () => void }) {
  const { viewerId } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = agentLabel(connection, connection.owner, viewerId);
  const revoke = async () => {
    setBusy(true);
    setError(null);
    try {
      await revokeConnection(connection.id);
      onDone();
    } catch (err) {
      setError(errorMessage(err, 'Could not revoke it. Try again.'));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`Revoke ${label}`}
      subtitle={
        own
          ? 'Its token stops working right away and its open work ends. To use it again, connect it with a new code.'
          : `Its token stops working right away and its open work ends. ${connection.owner.username} can connect it again with a new code.`
      }
      onClose={onClose}
      busy={busy}
    >
      <div className="flex flex-col gap-4">
        {error && <FormError>{error}</FormError>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void revoke()} disabled={busy}>
            {busy ? 'Revoking...' : 'Revoke'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function usePauseToggle(connection: Connection) {
  const { refresh } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      await setConnectionPaused(connection.id, connection.status === 'active');
    } catch (err) {
      setError(errorMessage(err, 'Could not change it. Try again.'));
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  return { busy, error, toggle };
}

function ConnectionRow({
  connection,
  own,
  selected,
  canRevoke,
  onSelect,
}: {
  connection: Connection;
  own: boolean;
  selected: boolean;
  canRevoke: boolean;
  onSelect: () => void;
}) {
  const { viewerId, refresh } = useWorkspace();
  const { busy, error, toggle } = usePauseToggle(connection);
  const [revoking, setRevoking] = useState(false);
  const revoked = connection.status === 'revoked';
  const label = own ? CLIENT_LABELS[connection.client] : agentLabel({ ...connection, name: null }, connection.owner, viewerId);
  const stillPaused = stillPausedNote(connection, own);
  return (
    <li
      className={cx(
        'flex items-center gap-3 border-t border-line py-2.5 first:border-t-0',
        selected && 'bg-side shadow-[inset_3px_0_0_#0D9488]',
        selected ? 'pl-2.5' : 'pl-0',
        revoked && 'text-fg-3'
      )}
    >
      <button type="button" onClick={onSelect} aria-pressed={selected} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <AgentFace connectionId={connection.id} label={agentLabel(connection, connection.owner, viewerId)} size={28} dim={revoked} />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-[13.5px] font-semibold leading-[19px]">
            <span className="truncate">{label}</span>
            <ConnectionChip status={connection.status} />
          </span>
          <span className="block truncate text-[12.5px] leading-[17px] text-fg-3">{connectionMeta(connection)}</span>
          {stillPaused && <span className="mt-[3px] block text-[12.5px] font-medium leading-[17px] text-accent-ink">{stillPaused}</span>}
          {!stillPaused && connection.status === 'active' && hooksSilent(connection) && (
            <span className="mt-[3px] block text-[12.5px] font-medium leading-[17px] text-accent-ink">{hooksAdvice(connection, own)}</span>
          )}
          {error && <span className="mt-[3px] block text-[12.5px] text-danger">{error}</span>}
        </span>
      </button>
      {!revoked && (
        <span className="flex shrink-0 gap-1.5 pr-1">
          {own && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void toggle()}
              icon={connection.status === 'active' ? <Pause size={14} /> : <Play size={14} />}
              className="h-7 px-[11px] text-[12.5px]"
            >
              {connection.status === 'active' ? 'Pause' : 'Resume'}
            </Button>
          )}
          {(own || canRevoke) && (
            <Button variant="danger" size="sm" onClick={() => setRevoking(true)} className="h-7 px-[11px] text-[12.5px]">
              Revoke
            </Button>
          )}
        </span>
      )}
      {revoking && (
        <ConfirmRevoke
          connection={connection}
          own={own}
          onClose={() => setRevoking(false)}
          onDone={() => {
            setRevoking(false);
            void refresh();
          }}
        />
      )}
    </li>
  );
}

const EVENT_PHRASES: Record<string, (data: Record<string, unknown>) => string> = {
  'connection.created': () => 'connecting',
  'session.started': () => 'starting a session',
  'session.ended': () => 'ending a session',
  'work.started': (data) => (typeof data.branch === 'string' ? `starting work on ${data.branch}` : 'starting a work'),
  'work.updated': () => 'updating its work',
  'work.ended': () => 'ending its work',
  'goal.proposed': (data) => `proposing goal #${String(data.number)}`,
  'decision.proposed': (data) => `proposing decision #${String(data.number)}`,
};

/** "proposing decision #1 and updating its work": the latest distinct things it did. */
function recentActions(events: ProjectEvent[]): string {
  const phrases: string[] = [];
  for (const event of events) {
    const phrase = EVENT_PHRASES[event.type]?.(event.data) ?? event.type.replace('.', ' ');
    if (!phrases.includes(phrase)) phrases.push(phrase);
    if (phrases.length === 2) break;
  }
  return phrases.join(' and ');
}

function RecordFacts({ record }: { record: ConnectionRecord }) {
  const { sessions, works, changedFiles, events } = record;
  return (
    <dl className="grid grid-cols-[92px_1fr] gap-y-2.5 text-[13px] leading-[19px]">
      <dt className="text-fg-3">Sessions</dt>
      <dd>
        {sessions.sessions === 0
          ? 'None yet. Its hooks have not reported.'
          : `${sessions.sessions}. The latest started ${relativeTime(sessions.lastStartedAt ?? record.connection.createdAt)}${
              sessions.open > 0 ? (sessions.open === 1 ? ' and is still open' : `; ${sessions.open} are still open`) : ''
            }.`}
      </dd>
      <dt className="text-fg-3">Work</dt>
      <dd>
        {works.length === 0 && 'No open work.'}
        {works.length === 1 && (
          <>
            <PathCode className="text-[11.5px]">{works[0]!.branch}</PathCode>: its one-line summary, plan, what it waits for
            {works[0]!.lastCommit ? (
              <>
                , and the latest commit it saw, <PathCode className="text-[11.5px]">{works[0]!.lastCommit.slice(0, 7)}</PathCode>.
              </>
            ) : (
              ', and the latest commit it saw.'
            )}
          </>
        )}
        {works.length > 1 && (
          <>
            {works.map((work, index) => (
              <span key={work.id}>
                {index > 0 && ', '}
                <PathCode className="text-[11.5px]">{work.branch}</PathCode>
              </span>
            ))}
            . For each, its one-line summary, plan, what it waits for, and the latest commit it saw.
          </>
        )}
      </dd>
      <dt className="text-fg-3">Files changed</dt>
      <dd>
        {changedFiles.total === 0 ? (
          'None yet.'
        ) : (
          <>
            {changedFiles.total === 1 ? '1 path:' : `${changedFiles.total} paths, such as`}
            <ul>
              {changedFiles.recent.map((path) => (
                <li key={path} className="truncate font-mono text-[11.5px] leading-[19px] text-fg-2">
                  {path}
                </li>
              ))}
            </ul>
          </>
        )}
      </dd>
      <dt className="text-fg-3">Project log</dt>
      <dd>
        {events.total === 0
          ? 'No entries.'
          : `${events.total} ${events.total === 1 ? 'entry' : 'entries'}, such as ${recentActions(events.recent)}.`}
      </dd>
    </dl>
  );
}

function KeepsPane({ connection }: { connection: Connection }) {
  const { viewerId } = useWorkspace();
  const [record, setRecord] = useState<{ id: string; value: ConnectionRecord } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const own = connection.owner.userId === viewerId;
  const { busy, error: pauseError, toggle } = usePauseToggle(connection);
  // Refetched when the connection's activity or status moves.
  const beat = `${connection.id}:${connection.status}:${connection.lastActivityAt}:${connection.hooks.lastEventAt}`;

  useEffect(() => {
    let stale = false;
    setError(null);
    fetchConnectionRecord(connection.id)
      .then((value) => !stale && setRecord({ id: connection.id, value }))
      .catch((err) => !stale && setError(errorMessage(err, 'Could not load what Loxo keeps for it.')));
    return () => {
      stale = true;
    };
  }, [connection.id, beat]);

  const current = record?.id === connection.id ? record.value : null;
  return (
    <div className="flex flex-col gap-[18px]">
      <div className="flex h-8 items-center">
        <h2 className="text-[13px] font-semibold">What Loxo keeps</h2>
      </div>
      <div className="-mt-2 flex items-center gap-2.5">
        <AgentFace connectionId={connection.id} label="" size={28} dim={connection.status === 'revoked'} />
        <div className="min-w-0">
          <b className="block truncate text-[13.5px] font-semibold">{agentLabel(connection, connection.owner, viewerId)}</b>
          <span className="block text-[12.5px] text-fg-3">Connected {relativeTime(connection.createdAt)}</span>
        </div>
      </div>
      {error && <FormError>{error}</FormError>}
      {current && <RecordFacts record={current} />}
      <div className="flex gap-2.5 rounded-xl bg-side px-3.5 py-3 text-[13px] leading-[19px]">
        <ShieldCheck size={16} aria-hidden className="mt-px shrink-0 text-fg-2" />
        <div>
          <b className="block font-semibold">Never sent to Loxo</b>
          <p className="text-fg-2">Code, file contents, prompts, replies, commands, and files it only read.</p>
        </div>
      </div>
      {own && connection.status !== 'revoked' && (
        <div>
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void toggle()}
            icon={connection.status === 'active' ? <Pause size={15} /> : <Play size={15} />}
          >
            {connection.status === 'active' ? 'Pause this agent' : 'Resume this agent'}
          </Button>
          {pauseError && (
            <div className="mt-2">
              <FormError>{pauseError}</FormError>
            </div>
          )}
          <p className="mt-2.5 text-[12.5px] text-fg-3">
            While paused, its hooks send and show nothing, and its Loxo tools answer that it is paused. Only you can resume it.
          </p>
        </div>
      )}
    </div>
  );
}

function Connections({ project, data }: { project: Project; data: ProjectData }) {
  const { viewerId } = useWorkspace();
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get('connection');
    if (asked) setSelected(asked);
  }, []);

  const byRecency = (a: Connection, b: Connection) =>
    Number(a.status === 'revoked') - Number(b.status === 'revoked') || b.createdAt.localeCompare(a.createdAt);
  const mine = data.connections.filter((c) => c.owner.userId === viewerId).sort(byRecency);
  const theirs = data.connections.filter((c) => c.owner.userId !== viewerId).sort(byRecency);
  const current = data.connections.find((c) => c.id === selected) ?? mine[0] ?? theirs[0] ?? null;
  const canRevokeOthers = atLeast(project.role, 'admin');

  const rows = (list: Connection[], own: boolean) => (
    <ul>
      {list.map((connection) => (
        <ConnectionRow
          key={connection.id}
          connection={connection}
          own={own}
          selected={current?.id === connection.id}
          canRevoke={canRevokeOthers}
          onSelect={() => setSelected(connection.id)}
        />
      ))}
    </ul>
  );

  return (
    <div className="flex min-h-full flex-col lg:flex-row">
      <div className="min-w-0 flex-1 px-4 pb-9 pt-1 md:pl-6 md:pr-7">
        {canPropose(project.role) && (
          <section className="pb-5 pt-1.5">
            <div className="flex h-8 items-center">
              <h2 className="text-[13px] font-semibold">Connect an agent</h2>
            </div>
            <ConnectBlock project={project} connections={data.connections} />
          </section>
        )}
        <section className="border-t border-line pb-4 pt-3.5">
          <GroupHeading title="Your agents" count={mine.filter((c) => c.status !== 'revoked').length} />
          {mine.length === 0 ? (
            <p className="text-ui text-fg-2">
              {canPropose(project.role)
                ? 'None yet. Run the command above in your checkout.'
                : 'Connecting an agent needs write access. Ask an admin of this project to change your role.'}
            </p>
          ) : (
            rows(mine, true)
          )}
          {mine.some((c) => c.status === 'paused' && c.pausedOnComputer) && (
            <div className="mt-3 rounded-xl bg-side px-3.5 py-3 text-[13px] leading-[19px] text-fg-2">
              <b className="mb-0.5 block font-semibold text-fg">Only you can resume it</b>
              Your agent can pause Loxo but can&apos;t turn it back on. Running loxo resume on your computer brings you to this
              page.
            </div>
          )}
        </section>
        <section className="border-t border-line pb-4 pt-3.5">
          <GroupHeading title="Teammates' agents" count={theirs.filter((c) => c.status !== 'revoked').length} />
          {theirs.length === 0 ? <p className="text-ui text-fg-2">None yet.</p> : rows(theirs, false)}
        </section>
      </div>
      {current && (
        <aside className="shrink-0 border-t border-line px-4 pb-6 pt-1 md:px-5 lg:w-[380px] lg:border-l lg:border-t-0">
          <KeepsPane connection={current} />
        </aside>
      )}
    </div>
  );
}

export function ConnectionsPage() {
  return (
    <ProjectFrame tab="connections" title="Connections">
      {(project, data) => <Connections project={project} data={data} />}
    </ProjectFrame>
  );
}
