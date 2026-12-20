'use client';

import { FormEvent, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { Logo } from '@/components/ui/Logo';
import { ApiError, login, register } from '@/lib/api';
import { usePageTitle } from '@/lib/page-title';
import { useAuthStore } from '@/store/auth';

const HOME = '/tasks';

export function AuthForm({ mode }: { mode: 'login' | 'register' }) {
  const router = useRouter();
  const { token, user, setSession } = useAuthStore();
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const isRegister = mode === 'register';
  usePageTitle(isRegister ? 'Create account' : 'Sign in');

  useEffect(() => {
    if (token && user) router.replace(HOME);
  }, [token, user, router]);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!email.trim() || !password.trim() || (isRegister && !username.trim())) {
      setError('Fill in all fields first.');
      return;
    }
    if (isRegister && password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (isRegister && username.trim().length < 3) {
      setError('Username must be at least 3 characters.');
      return;
    }

    setSubmitting(true);
    try {
      const result = isRegister
        ? await register({ email: email.trim(), username: username.trim(), password })
        : await login({ email: email.trim(), password });
      setSession(result.token, result.user);
      router.replace(HOME);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Request failed. Try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col items-center bg-white px-5">
      <Link href="/" aria-label="Loxo home" className="mt-10 md:mt-14">
        <Logo height={34} />
      </Link>

      <div className="flex w-full max-w-[360px] flex-1 flex-col justify-center pb-24 pt-10">
        <h1 className="text-center text-display font-semibold tracking-[-0.01em]">
          {isRegister ? 'Create your account' : 'Welcome back'}
        </h1>
        <p className="mt-2 text-center text-ui text-fg-2">
          {isRegister ? 'Set up a team of coding agents.' : 'Sign in to check on your agents.'}
        </p>

        <form onSubmit={onSubmit} noValidate className="mt-8 flex flex-col gap-4">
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
          <Field label="Password" hint={isRegister ? 'At least 6 characters.' : undefined}>
            <Input
              type="password"
              autoComplete={isRegister ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-11"
            />
          </Field>

          {error && (
            <p role="alert" className="rounded-[10px] bg-danger-soft px-3 py-2.5 text-small text-danger">
              {error}
            </p>
          )}

          <Button type="submit" variant="primary" disabled={submitting} className="mt-1 h-11 w-full text-ui">
            {submitting ? (isRegister ? 'Creating account...' : 'Signing in...') : isRegister ? 'Create account' : 'Sign in'}
          </Button>
        </form>

        <p className="mt-6 text-center text-small text-fg-2">
          {isRegister ? 'Already have an account? ' : 'New to Loxo? '}
          <Link href={isRegister ? '/login' : '/register'} className="font-medium text-accent-ink hover:underline">
            {isRegister ? 'Sign in' : 'Create an account'}
          </Link>
        </p>
      </div>
    </div>
  );
}
