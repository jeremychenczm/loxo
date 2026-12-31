'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy, Link2, Plug } from 'lucide-react';
import { PersonAvatar } from '@/components/ui/Avatar';
import { Button, LinkButton } from '@/components/ui/Button';
import { Select } from '@/components/ui/Field';
import { errorMessage } from '@/lib/error-copy';
import {
  canLeave,
  canManageMember,
  canManageMembers,
  DEFAULT_INVITE_EXPIRY_DAYS,
  grantableRoles,
  INVITE_EXPIRY_DAYS,
  inviteLink,
  ROLE_LABELS,
  sortMembers,
  type InviteExpiryDays,
} from '@/lib/members';
import { relativeTime, timeUntil } from '@/lib/time';
import { changeRole, createInvite, fetchInvites, leaveProject, removeMember, revokeInvite } from '@/lib/workspace/api';
import { agentLabel, canPropose, inSentence, personLabel } from '@/lib/workspace/overview';
import type { InvitableRole, Invite, Member, Project } from '@/lib/workspace/types';
import { AgentFace, Dialog, FormError, GroupHeading } from './parts';
import { ProjectFrame } from './ProjectFrame';
import { useWorkspace, type ProjectData } from './WorkspaceData';

/** Wording for member errors that differs on a project from a repository. */
const MEMBER_ERRORS = {
  use_leave: 'To remove yourself, use Leave project.',
  owner_cannot_leave: 'The owner cannot leave the project.',
  member_not_found: 'This person is no longer a member. The list now shows who is.',
};

/** "Dec 22", with the year once it is not this year's. */
function joinedOn(iso: string): string {
  const at = new Date(iso);
  const thisYear = at.getFullYear() === new Date().getFullYear();
  return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(thisYear ? {} : { year: 'numeric' }) });
}

function ConfirmDialog({
  title,
  subtitle,
  action,
  run,
  onClose,
}: {
  title: string;
  subtitle: string;
  action: string;
  run: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(errorMessage(err, 'That did not work. Try again.', MEMBER_ERRORS));
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} subtitle={subtitle} onClose={onClose} busy={busy}>
      <div className="flex flex-col gap-4">
        {error && <FormError>{error}</FormError>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void go()} disabled={busy}>
            {busy ? `${action}...` : action}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function MemberRow({ project, member, data }: { project: Project; member: Member; data: ProjectData }) {
  const { viewerId, refresh } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const self = member.userId === viewerId;
  const manageable = canManageMember(project.role, member.role, self);
  const agents = data.connections.filter((c) => c.owner.userId === member.userId && c.status !== 'revoked');
  const note = self
    ? member.role === 'owner'
      ? 'You, created this project'
      : 'You'
    : member.role === 'owner'
      ? 'Created this project'
      : member.addedBy
        ? `Invited by ${inSentence(personLabel(member.addedBy, viewerId))}`
        : null;

  const change = async (role: InvitableRole) => {
    setBusy(true);
    setError(null);
    try {
      await changeRole(project.id, member.userId, role);
    } catch (err) {
      setError(errorMessage(err, 'Could not change the role.', MEMBER_ERRORS));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  return (
    <tr className="border-t border-line first:border-t-0">
      <td className="py-2.5 pr-2">
        <div className="flex items-center gap-2.5">
          <PersonAvatar name={member.username} size={28} />
          <div className="min-w-0">
            <b className="block truncate text-[13.5px] font-semibold leading-[19px]">{member.username}</b>
            {note && <span className="block truncate text-[12.5px] leading-[17px] text-fg-3">{note}</span>}
            {error && <span className="block text-[12.5px] text-danger">{error}</span>}
          </div>
        </div>
      </td>
      <td className="px-2 py-2.5">
        {manageable ? (
          <Select
            aria-label={`Role of ${member.username}`}
            value={member.role}
            disabled={busy}
            onChange={(event) => void change(event.target.value as InvitableRole)}
            className="h-[30px] w-[118px] rounded-lg text-[13px]"
          >
            {grantableRoles(project.role).map((role) => (
              <option key={role} value={role}>
                {ROLE_LABELS[role]}
              </option>
            ))}
          </Select>
        ) : (
          <span className="text-[13px] text-fg-2">{ROLE_LABELS[member.role]}</span>
        )}
      </td>
      <td className="hidden px-2 py-2.5 sm:table-cell">
        <span className="inline-flex items-center gap-1 text-[12.5px] text-fg-2">
          {agents.map((agent) => (
            <AgentFace key={agent.id} connectionId={agent.id} label={agentLabel(agent, agent.owner, viewerId)} />
          ))}
          {agents.length === 0 ? 'No agents' : agents.length === 1 ? '1 agent' : `${agents.length} agents`}
        </span>
      </td>
      <td className="hidden px-2 py-2.5 text-[12.5px] text-fg-3 md:table-cell">Joined {joinedOn(member.createdAt)}</td>
      <td className="py-2.5 pl-2 text-right">
        {manageable && (
          <Button size="sm" onClick={() => setRemoving(true)} className="h-7 px-[11px] text-[12.5px]">
            Remove
          </Button>
        )}
      </td>
      {removing && (
        <ConfirmDialog
          title={`Remove ${member.username}`}
          subtitle={`${member.username} loses access to ${project.name}. Their agents are disconnected and their open work ends.`}
          action="Remove"
          run={async () => {
            await removeMember(project.id, member.userId);
            setRemoving(false);
            void refresh();
          }}
          onClose={() => setRemoving(false)}
        />
      )}
    </tr>
  );
}

function CreatedLink({ token, onDismiss }: { token: string; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  const link = inviteLink(window.location.origin, token);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="mb-3 rounded-[11px] bg-accent-wash px-3.5 py-3 shadow-[inset_0_0_0_1px_#B7EBE3]">
      <p className="text-[13px] font-medium text-accent-ink">Copy this link now. Loxo keeps only a fingerprint of it and cannot show it again.</p>
      <div className="mt-2 flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all font-mono text-[12.5px]">{link}</code>
        <Button size="sm" onClick={() => void copy()} icon={copied ? <Check size={14} /> : <Copy size={14} />}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Done
        </Button>
      </div>
    </div>
  );
}

function InviteLinks({ project }: { project: Project }) {
  const { viewerId } = useWorkspace();
  const roles = grantableRoles(project.role) as InvitableRole[];
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [role, setRole] = useState<InvitableRole>(roles.includes('write') ? 'write' : roles[0]!);
  const [days, setDays] = useState<InviteExpiryDays>(DEFAULT_INVITE_EXPIRY_DAYS);
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setInvites(await fetchInvites(project.id));
    } catch (err) {
      setError(errorMessage(err, 'Could not load the invite links.'));
    }
  }, [project.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const { token } = await createInvite(project.id, role, days);
      setCreated(token);
      await load();
    } catch (err) {
      setError(errorMessage(err, 'Could not create the link.'));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (invite: Invite) => {
    setError(null);
    try {
      await revokeInvite(project.id, invite.id);
      await load();
    } catch (err) {
      setError(errorMessage(err, 'Could not revoke the link.'));
    }
  };

  return (
    <section className="mt-3.5 border-t border-line pb-4 pt-3.5">
      <GroupHeading title="Invite links" count={invites?.length} />
      <div className="mb-2.5 flex flex-wrap items-center gap-2 text-[13px] text-fg-2">
        <label className="flex items-center gap-2 whitespace-nowrap">
          Role
          <Select value={role} onChange={(event) => setRole(event.target.value as InvitableRole)} className="h-8 w-[116px] rounded-[9px] text-[13px]">
            {roles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </Select>
        </label>
        <label className="flex items-center gap-2 whitespace-nowrap">
          Expires in
          <Select
            value={days}
            onChange={(event) => setDays(Number(event.target.value) as InviteExpiryDays)}
            className="h-8 w-[104px] rounded-[9px] text-[13px]"
          >
            {INVITE_EXPIRY_DAYS.map((d) => (
              <option key={d} value={d}>
                {d === 1 ? '1 day' : `${d} days`}
              </option>
            ))}
          </Select>
        </label>
        <Button size="sm" icon={<Link2 size={15} />} disabled={busy} onClick={() => void create()}>
          {busy ? 'Creating...' : 'Create link'}
        </Button>
      </div>
      {created && <CreatedLink token={created} onDismiss={() => setCreated(null)} />}
      {error && (
        <div className="mb-2">
          <FormError>{error}</FormError>
        </div>
      )}
      {invites && invites.length > 0 && (
        <table className="w-full">
          <tbody>
            {invites.map((invite) => (
              <tr key={invite.id} className="border-t border-line text-[13.5px] first:border-t-0">
                <td className="py-2.5 pr-2 text-[12.5px] text-fg-2">Link created {relativeTime(invite.createdAt)}</td>
                <td className="px-2 py-2.5">{ROLE_LABELS[invite.role]}</td>
                <td className="px-2 py-2.5 text-[12.5px] text-fg-3">Expires {timeUntil(invite.expiresAt) ?? 'now'}</td>
                <td className="hidden px-2 py-2.5 text-[12.5px] text-fg-3 sm:table-cell">
                  Created by {inSentence(personLabel(invite.createdBy, viewerId))}
                </td>
                <td className="py-2.5 pl-2 text-right">
                  <Button size="sm" onClick={() => void revoke(invite)} className="h-7 px-[11px] text-[12.5px]">
                    Revoke
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="mt-2.5 text-[12.5px] text-fg-3">
        Anyone with the link can join with that role. On a server that only accepts invited sign-ups, it also lets them create an
        account.
      </p>
    </section>
  );
}

function Members({ project, data }: { project: Project; data: ProjectData }) {
  const router = useRouter();
  const { reloadProjects } = useWorkspace();
  const [leaving, setLeaving] = useState(false);
  const members = sortMembers(data.members);
  return (
    <div className="max-w-[800px] px-4 pb-9 pt-1.5 md:pl-6 md:pr-7">
      <section>
        <GroupHeading title="Members" count={members.length} />
        <table className="w-full">
          <tbody>
            {members.map((member) => (
              <MemberRow key={member.userId} project={project} member={member} data={data} />
            ))}
          </tbody>
        </table>
        {canLeave(project.role) && (
          <div className="mt-3">
            <Button variant="ghost" size="sm" onClick={() => setLeaving(true)}>
              Leave project
            </Button>
          </div>
        )}
      </section>
      {canManageMembers(project.role) && <InviteLinks project={project} />}
      {leaving && (
        <ConfirmDialog
          title={`Leave ${project.name}`}
          subtitle="You lose access to it. Your agents are disconnected and your open work ends. To come back, you need a new invite link."
          action="Leave"
          run={async () => {
            await leaveProject(project.id);
            await reloadProjects();
            router.replace('/projects');
          }}
          onClose={() => setLeaving(false)}
        />
      )}
    </div>
  );
}

export function MembersPage() {
  return (
    <ProjectFrame
      tab="members"
      title="Members"
      action={(project) =>
        canPropose(project.role) && (
          <LinkButton href={`/projects/${project.id}/connections`} variant="primary" size="sm" icon={<Plug size={15} />}>
            Connect an agent
          </LinkButton>
        )
      }
    >
      {(project, data) => <Members project={project} data={data} />}
    </ProjectFrame>
  );
}
