import Link from 'next/link';
import type { ReactNode } from 'react';
import { Logo } from '@/components/ui/Logo';
import { AskPreview } from './AskPreview';

/** The signed-out page layout: the form on the left and, on wide screens, an animated @-question on the right. */
export function AuthFrame({ title, subtitle, children }: { title: ReactNode; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid min-h-dvh bg-side lg:grid-cols-2">
      <div className="flex flex-col px-6 py-8 md:px-14 md:py-10">
        <Link href="/" aria-label="Loxo home" className="self-start">
          <Logo size={34} wordmark />
        </Link>

        <div className="mx-auto flex w-full max-w-[360px] flex-1 flex-col justify-center pb-16 pt-10">
          <h1 className="text-display font-semibold tracking-[-0.01em]">{title}</h1>
          {subtitle && <p className="mt-2 text-ui text-fg-2">{subtitle}</p>}
          {children}
        </div>
      </div>

      <AskPreview />
    </div>
  );
}

export function AuthAlert({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded-[10px] bg-danger-soft px-3 py-2.5 text-small text-danger">
      {children}
    </p>
  );
}

export function AuthFooter({ children }: { children: ReactNode }) {
  return <p className="mt-6 text-small text-fg-2">{children}</p>;
}

export function AuthLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="font-medium text-accent-ink hover:underline">
      {children}
    </Link>
  );
}
