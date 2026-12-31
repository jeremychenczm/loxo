'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { AuthAlert, AuthFooter, AuthFrame, AuthLink } from '@/components/auth/AuthFrame';
import { Button, LinkButton } from '@/components/ui/Button';
import type { ApiError } from '@/lib/api';
import { invitePath, signInHref, signUpHref } from '@/lib/auth-links';
import { errorMessage, isDeadInvite } from '@/lib/error-copy';
import { ROLE_LABELS } from '@/lib/members';
import { usePageTitle } from '@/lib/page-title';
import { clockTime, timeUntil } from '@/lib/time';
import { acceptProjectInvite, fetchProjectInvite } from '@/lib/workspace/api';
import type { InvitableRole, ProjectInvitePreview } from '@/lib/workspace/types';
import { useAuthStore } from '@/store/auth';

type State =
  | { status: 'loading' }
  | { status: 'ok'; preview: ProjectInvitePreview }
  | { status: 'dead'; code: string; message: string }
  | { status: 'error'; message: string };

const DEAD_TITLES: Record<string, string> = {
  invite_expired: 'This invite has expired',
  invite_revoked: 'This invite was revoked',
};

const INVITE_ERRORS = {
  invite_expired: 'This invite link has expired. Ask a project admin for a new one.',
  invite_revoked: 'This invite link was revoked. Ask a project admin for a new one.',
};

/** What each role can do in a project, next to the role an invite grants. */
const ROLE_NOTES: Record<InvitableRole, string> = {
  read: 'Can see the project, its work and its decisions',
  write: 'Can also connect agents and propose goals and decisions',
  maintain: 'Can also confirm and withdraw goals and decisions',
  admin: 'Can also invite people and manage members',
};

function Detail({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex gap-4 px-3.5 py-2.5">
      <dt className="w-[84px] shrink-0 text-small text-fg-3">{term}</dt>
      <dd className="min-w-0 flex-1 text-small text-fg">{children}</dd>
    </div>
  );
}

/** The page a project invite link opens on a workspace server; it works signed in or signed out. */
export function ProjectInvitePage({ token }: { token: string }) {
  const router = useRouter();
  const { token: session, user, hasHydrated, logout } = useAuthStore();
  const [state, setState] = useState<State>({ status: 'loading' });
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const showFailure = (err: unknown) =>
    setState(
      isDeadInvite(err)
        ? { status: 'dead', code: (err as ApiError).code, message: errorMessage(err, undefined, INVITE_ERRORS) }
        : { status: 'error', message: errorMessage(err, 'Could not open this invite. Try again.') }
    );

  useEffect(() => {
    let current = true;
    fetchProjectInvite(token).then(
      (preview) => current && setState({ status: 'ok', preview }),
      (err: unknown) => current && showFailure(err)
    );
    return () => {
      current = false;
    };
  }, [token]);

  usePageTitle(state.status === 'ok' ? `Join ${state.preview.project.name}` : 'Invite');

  if (!hasHydrated || state.status === 'loading') return null;
  const signedIn = Boolean(session && user);

  if (state.status !== 'ok') {
    return (
      <AuthFrame
        title={state.status === 'dead' ? (DEAD_TITLES[state.code] ?? 'This invite link is not valid') : 'Could not open this invite'}
        subtitle={state.message}
      >
        <AuthFooter>
          {signedIn ? (
            <AuthLink href="/projects">Go to your projects</AuthLink>
          ) : (
            <>
              Have an account? <AuthLink href="/login">Sign in</AuthLink>
            </>
          )}
        </AuthFooter>
      </AuthFrame>
    );
  }

  const { preview } = state;
  const left = timeUntil(preview.expiresAt);
  const join = async () => {
    setJoining(true);
    setJoinError(null);
    try {
      const result = await acceptProjectInvite(token);
      router.push(`/projects/${result.projectId}`);
    } catch (err) {
      if (isDeadInvite(err)) showFailure(err);
      else setJoinError(errorMessage(err, 'Could not join. Try again.'));
      setJoining(false);
    }
  };

  return (
    <AuthFrame title="You're invited" subtitle={`Join ${preview.project.name} on Loxo.`}>
      <dl className="mt-8 divide-y divide-line rounded-[10px] border border-line-strong">
        <Detail term="Project">
          <span className="font-semibold">{preview.project.name}</span>
          <span className="block font-mono text-meta text-fg-3">github.com/{preview.project.repository}</span>
        </Detail>
        <Detail term="Invited by">{preview.invitedBy.username}</Detail>
        <Detail term="Your role">
          <span className="font-medium">{ROLE_LABELS[preview.role]}</span>
          <span className="block text-meta text-fg-3">{ROLE_NOTES[preview.role]}</span>
        </Detail>
        <Detail term="Expires">
          {clockTime(preview.expiresAt)}
          {left && <span className="text-fg-3"> ({left})</span>}
        </Detail>
      </dl>

      {signedIn ? (
        <div className="mt-6 flex flex-col gap-3">
          {joinError && <AuthAlert>{joinError}</AuthAlert>}
          <Button variant="primary" onClick={() => void join()} disabled={joining} className="h-11 w-full text-ui">
            {joining ? 'Joining...' : `Join ${preview.project.name}`}
          </Button>
          <p className="text-small text-fg-3">
            Signed in as <span className="text-fg-2">{user!.username}</span>.{' '}
            <button type="button" onClick={logout} className="font-medium text-accent-ink hover:underline">
              Use another account
            </button>
          </p>
        </div>
      ) : (
        <div className="mt-6 flex flex-col gap-2.5">
          <LinkButton href={signInHref(invitePath(token))} variant="primary" className="h-11 w-full text-ui">
            Sign in to join
          </LinkButton>
          <LinkButton href={signUpHref(token)} className="h-11 w-full text-ui">
            Create an account
          </LinkButton>
        </div>
      )}
    </AuthFrame>
  );
}
