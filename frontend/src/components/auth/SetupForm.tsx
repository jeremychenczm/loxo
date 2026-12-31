'use client';

import { FormEvent, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, LinkButton } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { errorMessage } from '@/lib/error-copy';
import { usePageTitle } from '@/lib/page-title';
import { forgetServerInfo, setupOperator, useServerInfo } from '@/lib/server';
import { useAuthStore } from '@/store/auth';
import { AuthAlert, AuthFooter, AuthFrame, AuthLink } from './AuthFrame';

const MIN_PASSWORD = 8;

/**
 * Makes the first operator of a fresh server, with the setup token printed in
 * the server log. On a workspace server that is simply its first account.
 */
export function SetupForm() {
  const router = useRouter();
  const setSession = useAuthStore((s) => s.setSession);
  const { info, failed } = useServerInfo();
  const [setupToken, setSetupToken] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  usePageTitle('Set up this server');

  if (!info && !failed) return null;
  const workspace = info?.mode === 'workspace';

  if (info?.operatorExists) {
    return (
      <AuthFrame
        title="This server is set up"
        subtitle={
          workspace
            ? 'It already has its first account. Sign in with yours instead.'
            : 'It already has an operator. Sign in with your account instead.'
        }
      >
        <LinkButton href="/login" variant="primary" className="mt-8 h-11 w-full text-ui">
          Sign in
        </LinkButton>
      </AuthFrame>
    );
  }

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!setupToken.trim() || !email.trim() || !password) {
      setError('Enter the setup token, your email and a password.');
      return;
    }
    if (password.length < MIN_PASSWORD) {
      setError(`Password must be at least ${MIN_PASSWORD} characters.`);
      return;
    }
    if (username.trim() && username.trim().length < 3) {
      setError('Username must be at least 3 characters.');
      return;
    }
    setSubmitting(true);
    try {
      const result = await setupOperator({
        token: setupToken.trim(),
        email: email.trim(),
        password,
        ...(username.trim() ? { username: username.trim() } : {}),
      });
      forgetServerInfo();
      setSession(result.token, result.user);
      router.replace(workspace ? '/projects/new' : '/repositories/new');
    } catch (err) {
      setError(
        errorMessage(err, 'Could not set up the server. Try again.', {
          unauthorized: 'An account with this email already exists, and that is not its password.',
        })
      );
      setSubmitting(false);
    }
  };

  return (
    <AuthFrame
      title="Set up this server"
      subtitle={
        workspace
          ? 'Create its first account. Everyone else joins through an invite link from one of your projects.'
          : 'Become its operator. The operator adds repositories and chooses who owns them.'
      }
    >
      <form onSubmit={onSubmit} noValidate className="mt-8 flex flex-col gap-4">
        <Field label="Setup token" hint="Printed in the server log when Loxo starts. It works once.">
          <Input
            value={setupToken}
            onChange={(e) => setSetupToken(e.target.value)}
            className="h-11 font-mono"
            spellCheck={false}
            autoComplete="off"
            autoFocus
          />
        </Field>
        <Field label="Email">
          <Input
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            className="h-11"
          />
        </Field>
        <Field
          label="Password"
          hint={`At least ${MIN_PASSWORD} characters. If you already have an account here, use its password.`}
        >
          <Input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-11"
          />
        </Field>
        <Field
          label={
            <>
              Username <span className="font-normal text-fg-3">(optional)</span>
            </>
          }
          hint="Needed for a new account. Leave it empty if this email already has an account."
        >
          <Input autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} className="h-11" />
        </Field>

        {error && <AuthAlert>{error}</AuthAlert>}

        <Button type="submit" variant="primary" disabled={submitting} className="mt-1 h-11 w-full text-ui">
          {submitting ? 'Setting up...' : 'Set up server'}
        </Button>
      </form>

      <AuthFooter>
        Already set up? <AuthLink href="/login">Sign in</AuthLink>
      </AuthFooter>
    </AuthFrame>
  );
}
