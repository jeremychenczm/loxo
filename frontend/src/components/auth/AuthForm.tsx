'use client';

import { FormEvent, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { login, register } from '@/lib/api';
import { afterAuthPath, inviteTokenFromPath, signInHref, signUpHref } from '@/lib/auth-links';
import { errorMessage, isDeadInvite } from '@/lib/error-copy';
import { fetchInvitePreview, invitePath } from '@/lib/members';
import { usePageTitle } from '@/lib/page-title';
import { useServerInfo } from '@/lib/server';
import { fetchProjectInvite } from '@/lib/workspace/api';
import { useAuthStore } from '@/store/auth';
import { AuthAlert, AuthFooter, AuthFrame, AuthLink } from './AuthFrame';

const MIN_PASSWORD = 8;

type InviteState =
  | { status: 'none' }
  | { status: 'loading' }
  /** `joining` names the repository or project the link opens. */
  | { status: 'ok'; joining: string }
  /** The link cannot be used; the account is created without it. */
  | { status: 'dead'; message: string }
  /** The preview failed for another reason; the server still checks the token on sign-up. */
  | { status: 'unknown' };

/** Expects to render inside a Suspense boundary (it reads the query string). */
export function AuthForm({ mode }: { mode: 'login' | 'register' }) {
  const router = useRouter();
  const params = useSearchParams();
  const { token, user, setSession } = useAuthStore();
  const { info: server, failed: serverUnknown } = useServerInfo();
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const isRegister = mode === 'register';
  const next = params.get('next');
  const inviteToken = isRegister ? params.get('invite')?.trim() || null : inviteTokenFromPath(next);
  const [invite, setInvite] = useState<InviteState>(inviteToken && isRegister ? { status: 'loading' } : { status: 'none' });
  const joining = invite.status === 'ok' || invite.status === 'unknown' || invite.status === 'loading';
  const destination = isRegister ? afterAuthPath({ invite: joining ? inviteToken : null, next }) : afterAuthPath({ next });

  usePageTitle(isRegister ? 'Create account' : 'Sign in');

  useEffect(() => {
    if (token && user) router.replace(destination);
  }, [token, user, router, destination]);

  // A workspace server invites to projects, an engine server to repositories.
  const serverMode = server?.mode ?? (serverUnknown ? 'engine' : null);
  useEffect(() => {
    if (!isRegister || !inviteToken || !serverMode) return;
    let current = true;
    const preview =
      serverMode === 'workspace'
        ? fetchProjectInvite(inviteToken).then((p) => p.project.name)
        : fetchInvitePreview(inviteToken).then((p) => p.repository.name);
    preview.then(
      (joining) => current && setInvite({ status: 'ok', joining }),
      (err: unknown) =>
        current && setInvite(isDeadInvite(err) ? { status: 'dead', message: errorMessage(err) } : { status: 'unknown' })
    );
    return () => {
      current = false;
    };
  }, [isRegister, inviteToken, serverMode]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!email.trim() || !password.trim() || (isRegister && !username.trim())) {
      setError('Fill in all fields first.');
      return;
    }
    if (isRegister && password.length < MIN_PASSWORD) {
      setError(`Password must be at least ${MIN_PASSWORD} characters.`);
      return;
    }
    if (isRegister && username.trim().length < 3) {
      setError('Username must be at least 3 characters.');
      return;
    }

    setSubmitting(true);
    try {
      const result = isRegister
        ? await register({
            email: email.trim(),
            username: username.trim(),
            password,
            ...(joining && inviteToken ? { inviteToken } : {}),
          })
        : await login({ email: email.trim(), password });
      setSession(result.token, result.user);
      router.replace(destination);
    } catch (err) {
      setError(errorMessage(err, 'Request failed. Try again.', isRegister ? {} : { unauthorized: 'Wrong email or password.' }));
    } finally {
      setSubmitting(false);
    }
  };

  // A register form shows only once the server's sign-up rule is known, so a closed server never offers one.
  const signupClosed = isRegister && server?.signup === 'invite' && !joining;
  const waiting = isRegister && ((!server && !serverUnknown) || invite.status === 'loading');

  if (signupClosed) {
    const dead = invite.status === 'dead';
    return (
      <AuthFrame
        title={dead ? 'This invite link cannot be used' : 'Sign-up needs an invite'}
        subtitle={
          dead
            ? invite.message
            : `This server only accepts new accounts through an invite link. Ask ${
                server?.mode === 'workspace' ? 'a project admin' : 'a repository admin'
              } to send you one, then open it.`
        }
      >
        <AuthFooter>
          Already have an account? <AuthLink href={signInHref(next)}>Sign in</AuthLink>
        </AuthFooter>
      </AuthFrame>
    );
  }

  const repositoryName = invite.status === 'ok' ? invite.joining : null;
  const subtitle = isRegister
    ? repositoryName
      ? `Create an account to join ${repositoryName}.`
      : 'Set up a team of coding agents.'
    : inviteToken
      ? 'Sign in to accept your invite.'
      : 'Sign in to check on your agents.';

  return (
    <AuthFrame title={isRegister ? 'Create your account' : 'Welcome back'} subtitle={subtitle}>
      {waiting ? (
        <p className="mt-8 text-small text-fg-3">Loading...</p>
      ) : (
        <form onSubmit={onSubmit} noValidate className="mt-8 flex flex-col gap-4">
          {invite.status === 'dead' && (
            <p className="rounded-[10px] bg-side px-3 py-2.5 text-small text-fg-2">
              {invite.message} You can still create an account.
            </p>
          )}
          <Field label="Email">
            <Input
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="h-11"
              autoFocus
            />
          </Field>
          {isRegister && (
            <Field label="Username" hint="At least 3 characters.">
              <Input
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="h-11"
              />
            </Field>
          )}
          <Field label="Password" hint={isRegister ? `At least ${MIN_PASSWORD} characters.` : undefined}>
            <Input
              type="password"
              autoComplete={isRegister ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-11"
            />
          </Field>

          {error && <AuthAlert>{error}</AuthAlert>}

          <Button type="submit" variant="primary" disabled={submitting} className="mt-1 h-11 w-full text-ui">
            {submitting
              ? isRegister
                ? 'Creating account...'
                : 'Signing in...'
              : isRegister
                ? 'Create account'
                : 'Sign in'}
          </Button>
        </form>
      )}

      <AuthFooter>
        {isRegister ? (
          <>
            Already have an account?{' '}
            <AuthLink href={signInHref(joining && inviteToken ? invitePath(inviteToken) : next)}>Sign in</AuthLink>
          </>
        ) : (
          <>
            New to Loxo? <AuthLink href={signUpHref(inviteToken)}>Create an account</AuthLink>
          </>
        )}
      </AuthFooter>
      {!isRegister && server?.operatorExists === false && (
        <p className="mt-2 text-small text-fg-3">
          First time running this server?{' '}
          <AuthLink href="/setup">Set up this server</AuthLink>
        </p>
      )}
    </AuthFrame>
  );
}
