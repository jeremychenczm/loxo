import Link from 'next/link';
import type { ReactNode } from 'react';
import { Logo } from '@/components/ui/Logo';

/** The signed-out page layout: the mark on top, then a narrow centered column. */
export function AuthFrame({ title, subtitle, children }: { title: ReactNode; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center bg-white px-5">
      <Link href="/" aria-label="Loxo home" className="mt-10 md:mt-14">
        <Logo size={34} wordmark />
      </Link>

      <div className="flex w-full max-w-[360px] flex-1 flex-col justify-center pb-24 pt-10">
        <h1 className="text-center text-display font-semibold tracking-[-0.01em]">{title}</h1>
        {subtitle && <p className="mt-2 text-center text-ui text-fg-2">{subtitle}</p>}
        {children}
      </div>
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
  return <p className="mt-6 text-center text-small text-fg-2">{children}</p>;
}

export function AuthLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="font-medium text-accent-ink hover:underline">
      {children}
    </Link>
  );
}
