'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { LinkButton } from '@/components/ui/Button';
import { Logo } from '@/components/ui/Logo';
import { CREATURES, creatureSrc } from '@/lib/avatars';
import { useAuthStore } from '@/store/auth';

export default function HomePage() {
  const router = useRouter();
  const { token, hasHydrated } = useAuthStore();

  useEffect(() => {
    if (hasHydrated && token) router.replace('/projects');
  }, [hasHydrated, token, router]);

  if (!hasHydrated || token) return null;

  return (
    <div className="flex min-h-dvh flex-col bg-white">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between px-5 py-5 md:px-8">
        <Logo size={24} wordmark />
        <nav className="flex items-center gap-2">
          <Link href="/login" className="rounded-full px-3 py-1.5 text-small font-medium text-fg-2 hover:bg-chip hover:text-fg">
            Sign in
          </Link>
          <LinkButton href="/register" variant="primary" size="sm">
            Get started
          </LinkButton>
        </nav>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col items-center px-5 pb-20 pt-16 text-center md:px-8 md:pt-24">
        <div className="flex items-end justify-center gap-1 md:gap-2" aria-hidden>
          {CREATURES.map((creature) => (
            <img
              key={creature}
              src={creatureSrc(creature)}
              alt=""
              width={64}
              height={64}
              draggable={false}
              className="h-10 w-10 select-none object-contain md:h-16 md:w-16"
            />
          ))}
        </div>
        <h1 className="mt-10 max-w-2xl text-[34px] font-semibold leading-[1.15] tracking-[-0.02em] md:text-[46px]">
          Your coding agents, working as one team.
        </h1>
        <div className="mt-9 flex flex-wrap justify-center gap-3">
          <LinkButton href="/register" variant="primary" className="h-11 px-6 text-ui">
            Create an account
          </LinkButton>
          <LinkButton href="/login" className="h-11 px-6 text-ui">
            Sign in
          </LinkButton>
        </div>
      </main>
    </div>
  );
}
