'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Field, Select } from '@/components/ui/Field';
import { ErrorNote, SettingsSection } from '@/components/ui/Settings';
import { errorMessage } from '@/lib/error-copy';
import {
  createInvite,
  DEFAULT_INVITE_EXPIRY_DAYS,
  fetchInvites,
  grantableRoles,
  INVITE_EXPIRY_DAYS,
  inviteLink,
  revokeInvite,
  ROLE_LABELS,
  ROLE_NOTES,
  type Invite,
  type InviteExpiryDays,
  type RepositoryRole,
} from '@/lib/members';
import type { Repository } from '@/lib/repositories';
import { clockTime, relativeTime, timeUntil } from '@/lib/time';

/** The link of an invite just created; the server returns its token only once. */
interface FreshLink {
  inviteId: string;
  role: RepositoryRole;
  link: string;
}

function FreshLinkBox({ fresh }: { fresh: FreshLink }) {
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<'yes' | 'manual' | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(fresh.link);
      setCopied('yes');
    } catch {
      input.current?.select();
      setCopied('manual');
    }
  };

  return (
    <div className="rounded-[10px] border border-accent/30 bg-accent-wash px-3.5 py-3">
      <p className="text-small font-medium">New invite link: {ROLE_LABELS[fresh.role]}</p>
      <div className="mt-2 flex gap-2">
        <input
          ref={input}
          readOnly
          value={fresh.link}
          aria-label="Invite link"
          onFocus={(e) => e.currentTarget.select()}
          className="h-9 min-w-0 flex-1 rounded-[10px] border border-line-strong bg-white px-3 font-mono text-small text-fg focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent-soft"
        />
        <Button onClick={() => void copy()} icon={copied === 'yes' ? <Check size={15} /> : <Copy size={15} />}>
          {copied === 'yes' ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p role="status" className="mt-2 text-meta text-fg-2">
        {copied === 'manual'
          ? 'The browser blocked copying. The link is selected; press Ctrl+C or Cmd+C.'
          : 'Copy it now: Loxo will not show this link again. If it gets lost, revoke it and create a new one.'}
      </p>
    </div>
  );
}

/** Invite links for admins and the owner: create one, see the active ones, revoke. */
export function InvitesSection({ repository }: { repository: Repository }) {
  const grantable = grantableRoles(repository.role);
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [role, setRole] = useState<RepositoryRole>(grantable.includes('write') ? 'write' : (grantable[0] ?? 'read'));
  const [days, setDays] = useState<InviteExpiryDays>(DEFAULT_INVITE_EXPIRY_DAYS);
  const [fresh, setFresh] = useState<FreshLink | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    fetchInvites(repository.id).then(
      (list) => current && setInvites(list),
      (err: unknown) => current && setLoadError(errorMessage(err, 'Could not load the invite links.'))
    );
    return () => {
      current = false;
    };
  }, [repository.id]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy('create');
    setError('');
    try {
      const { invite, token } = await createInvite(repository.id, { role, expiresInDays: days });
      setFresh({ inviteId: invite.id, role: invite.role, link: inviteLink(window.location.origin, token) });
      setInvites((list) => [invite, ...(list ?? [])]);
    } catch (err) {
      setError(errorMessage(err, 'Could not create the invite link.'));
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (invite: Invite) => {
    if (!window.confirm(`Revoke this ${ROLE_LABELS[invite.role]} invite link? Nobody can join with it afterwards.`)) return;
    setBusy(invite.id);
    setError('');
    try {
      await revokeInvite(repository.id, invite.id);
      setInvites((list) => list && list.filter((i) => i.id !== invite.id));
      if (fresh?.inviteId === invite.id) setFresh(null);
    } catch (err) {
      setError(errorMessage(err, 'Could not revoke the invite link.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsSection
      title="Invites"
      hint="Anyone with an invite link can join with its role until it expires or is revoked. One link works for several people."
    >
      <form onSubmit={(e) => void create(e)} className="flex flex-col gap-2">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Role" className="w-[150px]">
            <Select value={role} onChange={(e) => setRole(e.target.value as RepositoryRole)}>
              {grantable.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABELS[r]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Expires after" className="w-[130px]">
            <Select value={days} onChange={(e) => setDays(Number(e.target.value) as InviteExpiryDays)}>
              {INVITE_EXPIRY_DAYS.map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? '1 day' : `${d} days`}
                </option>
              ))}
            </Select>
          </Field>
          <Button type="submit" variant="primary" disabled={busy === 'create' || grantable.length === 0}>
            {busy === 'create' ? 'Creating...' : 'Create invite link'}
          </Button>
        </div>
        <p className="text-meta text-fg-3">{ROLE_NOTES[role]}.</p>
      </form>

      {fresh && <FreshLinkBox key={fresh.inviteId} fresh={fresh} />}
      {error && <ErrorNote>{error}</ErrorNote>}
      {loadError && <ErrorNote>{loadError}</ErrorNote>}

      {invites && invites.length === 0 && <p className="text-small text-fg-3">No active invite links.</p>}
      {invites && invites.length > 0 && (
        <div>
          <h3 className="mb-2 text-small font-medium">Active links</h3>
          <ul className="divide-y divide-line rounded-[10px] border border-line-strong">
            {invites.map((invite) => {
              const left = timeUntil(invite.expiresAt);
              return (
                <li key={invite.id} className="flex items-center gap-3 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-small">
                      <span className="font-medium">{ROLE_LABELS[invite.role]}</span>
                      <span className="text-fg-3">
                        {' '}
                        · created by {invite.createdBy.username} {relativeTime(invite.createdAt)}
                      </span>
                    </p>
                    <p className="truncate text-meta text-fg-3" title={clockTime(invite.expiresAt)}>
                      {left ? `Expires ${left}` : 'Expired'}
                    </p>
                  </div>
                  <Button size="sm" variant="danger" disabled={busy === invite.id} onClick={() => void revoke(invite)}>
                    {busy === invite.id ? 'Revoking...' : 'Revoke'}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </SettingsSection>
  );
}
