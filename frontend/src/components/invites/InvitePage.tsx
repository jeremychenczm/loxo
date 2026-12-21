'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { AuthAlert, AuthFooter, AuthFrame, AuthLink } from '@/components/auth/AuthFrame';
import { Button, LinkButton } from '@/components/ui/Button';
import { ApiError } from '@/lib/api';
import { HOME_PATH, signInHref, signUpHref } from '@/lib/auth-links';
import { errorMessage, isDeadInvite } from '@/lib/error-copy';
import { acceptInvite, fetchInvitePreview, invitePath, ROLE_LABELS, ROLE_NOTES, type InvitePreview } from '@/lib/members';
import { boardHref } from '@/lib/nav';
import { usePageTitle } from '@/lib/page-title';
import { clockTime, timeUntil } from '@/lib/time';
import { useAuthStore } from '@/store/auth';

type State =
  | { status: 'loading' }
  | { status: 'ok'; preview: InvitePreview }
  | { status: 'dead'; code: string; message: string }
  | { status: 'error'; message: string };

const DEAD_TITLES: Record<string, string> = {
  invite_expired: 'This invite has expired',
  invite_revoked: 'This invite was revoked',
};

function Detail({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex gap-4 px-3.5 py-2.5">
      <dt className="w-[84px] shrink-0 text-small text-fg-3">{term}</dt>
      <dd className="min-w-0 flex-1 text-small text-fg">{children}</dd>
    </div>
  );
}

/** The join page an invite link opens; it works signed in or signed out. */
export function InvitePage({ token }: { token: string }) {
  const router = useRouter();
  const { token: session, user, hasHydrated, logout } = useAuthStore();
  const [state, setState] = useState<State>({ status: 'loading' });
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [alreadyIn, setAlreadyIn] = useState<string | null>(null);

  const showFailure = (err: unknown) =>
    setState(
      isDeadInvite(err)
        ? { status: 'dead', code: (err as ApiError).code, message: errorMessage(err) }
        : { status: 'error', message: errorMessage(err, 'Could not open this invite. Try again.') }
    );

  useEffect(() => {
    let current = true;
    fetchInvitePreview(token).then(
      (preview) => current && setState({ status: 'ok', preview }),
      (err: unknown) => current && showFailure(err)
    );
    return () => {
      current = false;
    };
  }, [token]);

  usePageTitle(state.status === 'ok' ? `Join ${state.preview.repository.name}` : 'Invite');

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
            <AuthLink href={HOME_PATH}>Go to your tasks</AuthLink>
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
      const result = await acceptInvite(token);
      if (result.alreadyMember) {
        setAlreadyIn(result.repositoryId);
        setJoining(false);
        return;
      }
      router.push(boardHref({ repo: result.repositoryId }));
    } catch (err) {
      if (isDeadInvite(err)) showFailure(err);
      else setJoinError(errorMessage(err, 'Could not join. Try again.'));
      setJoining(false);
    }
  };

  return (
    <AuthFrame title="You're invited" subtitle={`Join ${preview.repository.name} on Loxo.`}>
      <dl className="mt-8 divide-y divide-line rounded-[10px] border border-line-strong">
        <Detail term="Repository">
          <span className="font-semibold">{preview.repository.name}</span>
        </Detail>
        <Detail term="Owner">{preview.owner.username}</Detail>
        <Detail term="Your role">
          <span className="font-medium">{ROLE_LABELS[preview.role]}</span>
          <span className="block text-meta text-fg-3">{ROLE_NOTES[preview.role]}</span>
        </Detail>
        <Detail term="Expires">
          {clockTime(preview.expiresAt)}
          {left && <span className="text-fg-3"> ({left})</span>}
        </Detail>
      </dl>

      {alreadyIn ? (
        <div className="mt-6 flex flex-col gap-3">
          <p role="status" className="text-center text-small text-fg-2">
            You are already a member of {preview.repository.name}.
          </p>
          <LinkButton href={boardHref({ repo: alreadyIn })} variant="primary" className="h-11 w-full text-ui">
            Open {preview.repository.name}
          </LinkButton>
        </div>
      ) : signedIn ? (
        <div className="mt-6 flex flex-col gap-3">
          {joinError && <AuthAlert>{joinError}</AuthAlert>}
          <Button variant="primary" onClick={() => void join()} disabled={joining} className="h-11 w-full text-ui">
            {joining ? 'Joining...' : `Join ${preview.repository.name}`}
          </Button>
          <p className="text-center text-small text-fg-3">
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
