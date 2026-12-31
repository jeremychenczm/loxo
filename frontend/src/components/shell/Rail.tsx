'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { CircleCheck, Folder, Inbox, LogOut, PanelLeft, Settings, SquarePen, Users, type LucideIcon } from 'lucide-react';
import { PersonAvatar } from '@/components/ui/Avatar';
import { IconButton } from '@/components/ui/Button';
import { Logo } from '@/components/ui/Logo';
import { cx } from '@/lib/cx';
import { useAuthStore } from '@/store/auth';
import { useShellData } from './ShellData';

function RailLink({
  href,
  label,
  icon: Icon,
  active,
  badge = 0,
}: {
  href: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  badge?: number;
}) {
  return (
    <Link
      href={href}
      aria-label={badge > 0 ? `${label} (${badge})` : label}
      title={label}
      aria-current={active ? 'page' : undefined}
      className={cx(
        'relative grid h-[34px] w-[34px] place-items-center rounded-[9px] transition-colors',
        active ? 'bg-sel text-fg' : 'text-fg-2 hover:bg-black/[0.045] hover:text-fg'
      )}
    >
      <Icon size={18} strokeWidth={1.75} />
      {badge > 0 && (
        <span className="absolute -right-[3px] -top-[3px] grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold text-white shadow-[0_0_0_2px_#F9F9F9]">
          {badge}
        </span>
      )}
    </Link>
  );
}

export function AccountMenu() {
  const router = useRouter();
  const { user, logout } = useAuthStore();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  if (!user) return null;
  return (
    <div ref={ref} className="relative">
      {open && (
        <div role="menu" className="absolute bottom-0 left-full z-50 ml-2 w-60 rounded-xl bg-white p-1 shadow-pop">
          <div className="px-2.5 py-2">
            <p className="truncate text-ui font-medium">{user.username}</p>
            <p className="truncate text-meta text-fg-3">{user.email}</p>
          </div>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              logout();
              router.replace('/login');
            }}
            className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-ui text-fg hover:bg-side"
          >
            <LogOut size={16} className="text-fg-2" /> Sign out
          </button>
        </div>
      )}
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Account"
        title={user.username}
        onClick={() => setOpen((v) => !v)}
        className="grid h-[34px] w-[34px] place-items-center rounded-[9px] transition-colors hover:bg-black/[0.045]"
      >
        <PersonAvatar name={user.username} size={28} />
      </button>
    </div>
  );
}

/**
 * The narrow column at the far left: the wordmark, the main pages, settings
 * and the account. `onExpand` is set while the sidebar beside it is collapsed.
 */
export function Rail({ onExpand }: { onExpand?: () => void }) {
  const pathname = usePathname();
  const { openRequests } = useShellData();
  return (
    <nav aria-label="Main" className="flex w-[60px] shrink-0 flex-col items-center gap-1.5 pb-2.5 pt-3">
      <Link href="/tasks" aria-label="Home" className="mb-3.5 mt-1">
        <Logo size={19} wordmark />
      </Link>
      {onExpand && (
        <>
          <IconButton label="Expand sidebar" className="h-[34px] w-[34px] rounded-[9px]" onClick={onExpand}>
            <PanelLeft size={18} />
          </IconButton>
          <RailLink href="/tasks/new" label="New task" icon={SquarePen} active={pathname === '/tasks/new'} />
          <span aria-hidden className="my-1 h-px w-6 bg-line-strong" />
        </>
      )}
      <RailLink
        href="/tasks"
        label="All tasks"
        icon={CircleCheck}
        active={pathname.startsWith('/tasks') && !(onExpand && pathname === '/tasks/new')}
      />
      <RailLink href="/inbox" label="Needs you" icon={Inbox} active={pathname === '/inbox'} badge={openRequests.length} />
      <RailLink href="/agents" label="Agents" icon={Users} active={pathname.startsWith('/agents')} />
      <RailLink href="/repositories" label="Repositories" icon={Folder} active={pathname.startsWith('/repositories')} />
      <div className="mt-auto flex flex-col items-center gap-2">
        <RailLink href="/settings/providers" label="Settings" icon={Settings} active={pathname.startsWith('/settings')} />
        <AccountMenu />
      </div>
    </nav>
  );
}
