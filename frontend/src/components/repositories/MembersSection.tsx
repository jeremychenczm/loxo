'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { UserMinus } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { PersonAvatar } from '@/components/ui/Avatar';
import { Button, IconButton } from '@/components/ui/Button';
import { Select } from '@/components/ui/Field';
import { ErrorNote, SettingsSection } from '@/components/ui/Settings';
import { errorMessage } from '@/lib/error-copy';
import {
  canManageMember,
  fetchMembers,
  grantableRoles,
  leaveRepository,
  removeMember,
  ROLE_LABELS,
  sortMembers,
  updateMemberRole,
  type Member,
  type RepositoryRole,
} from '@/lib/members';
import type { Repository } from '@/lib/repositories';
import { relativeTime } from '@/lib/time';

function membersHint(role: RepositoryRole | null): string {
  if (role === 'owner') return 'You can change anyone’s role except your own, and remove anyone but yourself.';
  if (role === 'admin') return 'You can change roles below admin. Only the owner changes or removes admins.';
  return 'The owner and admins manage members.';
}

function joinedText(member: Member): string {
  const when = relativeTime(member.createdAt);
  return member.addedBy && member.addedBy.userId !== member.userId
    ? `Added by ${member.addedBy.username} ${when}`
    : `Joined ${when}`;
}

export function MembersSection({ repository, viewerId }: { repository: Repository; viewerId: string | undefined }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const viewerRole = repository.role;
  const grantable = grantableRoles(viewerRole);

  useEffect(() => {
    let current = true;
    setMembers(null);
    setLoadError('');
    fetchMembers(repository.id).then(
      (list) => current && setMembers(sortMembers(list)),
      (err: unknown) => current && setLoadError(errorMessage(err, 'Could not load the members.'))
    );
    return () => {
      current = false;
    };
  }, [repository.id]);

  const changeRole = async (member: Member, role: RepositoryRole) => {
    if (role === member.role) return;
    setBusy(member.userId);
    setError('');
    try {
      const updated = await updateMemberRole(repository.id, member.userId, role);
      setMembers((list) => list && sortMembers(list.map((m) => (m.userId === member.userId ? { ...m, ...updated } : m))));
    } catch (err) {
      setError(errorMessage(err, `Could not change ${member.username}’s role.`));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (member: Member) => {
    if (!window.confirm(`Remove ${member.username} from ${repository.name}? They lose access to its tasks and rooms.`)) return;
    setBusy(member.userId);
    setError('');
    try {
      await removeMember(repository.id, member.userId);
      setMembers((list) => list && list.filter((m) => m.userId !== member.userId));
    } catch (err) {
      setError(errorMessage(err, `Could not remove ${member.username}.`));
    } finally {
      setBusy(null);
    }
  };

  const count = members?.length ?? 0;
  return (
    <SettingsSection
      title={members ? `Members (${count})` : 'Members'}
      hint={membersHint(viewerRole)}
    >
      {loadError && <ErrorNote>{loadError}</ErrorNote>}
      {!members && !loadError && <p className="text-small text-fg-3">Loading...</p>}
      {members && (
        <ul className="-mx-3">
          {members.map((member) => {
            const self = member.userId === viewerId;
            const manageable = canManageMember(viewerRole, member.role, self);
            return (
              <li key={member.userId} className="flex min-h-[52px] items-center gap-3 rounded-[10px] px-3 py-2">
                <PersonAvatar name={member.username} size={30} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-medium">
                    {member.username}
                    {self && <span className="font-normal text-fg-3"> (you)</span>}
                  </p>
                  <p className="truncate text-meta text-fg-3">{joinedText(member)}</p>
                </div>
                {manageable ? (
                  <>
                    <Select
                      aria-label={`Role for ${member.username}`}
                      value={member.role}
                      disabled={busy === member.userId}
                      onChange={(e) => void changeRole(member, e.target.value as RepositoryRole)}
                      className="h-8 w-[124px] text-small"
                    >
                      {grantable.map((role) => (
                        <option key={role} value={role}>
                          {ROLE_LABELS[role]}
                        </option>
                      ))}
                    </Select>
                    <IconButton
                      label={`Remove ${member.username}`}
                      disabled={busy === member.userId}
                      onClick={() => void remove(member)}
                      className="hover:bg-danger-soft hover:text-danger"
                    >
                      <UserMinus size={16} />
                    </IconButton>
                  </>
                ) : (
                  <span className="pr-1 text-small text-fg-2">{ROLE_LABELS[member.role]}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </SettingsSection>
  );
}

/** Lets anyone but the owner leave; afterwards the repository list opens. */
export function LeaveSection({ repository }: { repository: Repository }) {
  const router = useRouter();
  const { refresh } = useShellData();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const leave = async () => {
    if (!window.confirm(`Leave ${repository.name}? You lose access to its tasks and rooms until someone invites you again.`)) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      await leaveRepository(repository.id);
      await refresh();
      router.push('/repositories');
    } catch (err) {
      setError(errorMessage(err, 'Could not leave the repository.'));
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title="Leave repository"
      hint="You lose access to its tasks and rooms. An admin can invite you again later."
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      <div>
        <Button variant="danger" onClick={() => void leave()} disabled={busy}>
          {busy ? 'Leaving...' : 'Leave repository'}
        </Button>
      </div>
    </SettingsSection>
  );
}
