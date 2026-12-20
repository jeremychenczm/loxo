import Link from 'next/link';
import { Fragment, type ReactNode } from 'react';
import { Check, ChevronRight } from 'lucide-react';

/** Page header for a form page: links back up the trail, then the page's own name. */
export function CrumbHeader({ trail, title }: { trail: { href: string; label: string }[]; title: string }) {
  return (
    <header className="flex h-14 items-center gap-1.5 px-4 text-ui md:pl-6 md:pr-5">
      {trail.map((crumb) => (
        <Fragment key={crumb.href}>
          <Link href={crumb.href} className="truncate text-fg-2 hover:text-fg">
            {crumb.label}
          </Link>
          <ChevronRight size={14} className="shrink-0 text-fg-3" />
        </Fragment>
      ))}
      <h1 className="max-w-[70%] shrink-0 truncate font-semibold">{title}</h1>
    </header>
  );
}

export function SettingsSection({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="border-t border-line py-6">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {hint && <p className="mt-1 text-small text-fg-2">{hint}</p>}
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

export function SavedNote({ show }: { show: boolean }) {
  return show ? (
    <span role="status" className="flex items-center gap-1 text-small text-fg-2">
      <Check size={14} className="text-accent" /> Saved
    </span>
  ) : null;
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="rounded-[10px] bg-danger-soft px-3 py-2 text-small text-danger">
      {children}
    </div>
  );
}

export function errorText(err: unknown, fallback = 'Something went wrong.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
