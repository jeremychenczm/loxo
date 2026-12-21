'use client';

import Link from 'next/link';
import { Suspense, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { CircleCheck, Folder, Inbox, Menu, PanelLeft, Plus, Settings, SquarePen, Users, X, type LucideIcon } from 'lucide-react';
import { AvatarRosterProvider } from '@/components/ui/Avatar';
import { IconButton } from '@/components/ui/Button';
import { Logo } from '@/components/ui/Logo';
import { cx } from '@/lib/cx';
import { sectionOf, type AppSection } from '@/lib/nav';
import { ShellDataProvider, useShellData } from './ShellData';
import { Sidebar } from './Sidebar';

const SIDEBAR_OPEN_KEY = 'loxo.sidebarOpen';

const SECTIONS: Array<{ key: AppSection; label: string; href: string; icon: LucideIcon }> = [
  { key: 'tasks', label: 'Tasks', href: '/tasks', icon: CircleCheck },
  { key: 'team', label: 'Team', href: '/agents', icon: Users },
  { key: 'repos', label: 'Repos', href: '/repositories', icon: Folder },
];

function StripLink({
  href,
  label,
  icon: Icon,
  active,
  badge = 0,
  className,
}: {
  href: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  badge?: number;
  className?: string;
}) {
  return (
    <Link
      href={href}
      aria-label={label}
      title={label}
      aria-current={active ? 'page' : undefined}
      className={cx(
        'relative grid h-9 w-9 place-items-center rounded-lg transition-colors',
        active ? 'bg-sel text-fg' : 'text-fg-2 hover:bg-black/[0.045] hover:text-fg',
        className
      )}
    >
      <Icon size={17} strokeWidth={1.75} />
      {badge > 0 && (
        <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold text-white shadow-[0_0_0_2px_#F9F9F9]">
          {badge}
        </span>
      )}
    </Link>
  );
}

/** What stays of the sidebar while it is collapsed: the main pages as icons. */
function CollapsedSidebar({ onExpand }: { onExpand: () => void }) {
  const pathname = usePathname();
  const { openRequests } = useShellData();
  return (
    <nav aria-label="Main" className="flex w-[52px] shrink-0 flex-col items-center gap-1 pb-2.5 pt-[9px]">
      <IconButton label="Expand sidebar" onClick={onExpand}>
        <PanelLeft size={18} />
      </IconButton>
      <div className="mt-2 flex flex-col items-center gap-1">
        <StripLink href="/tasks/new" label="New task" icon={SquarePen} active={pathname === '/tasks/new'} />
        <StripLink
          href="/inbox"
          label="Needs you"
          icon={Inbox}
          active={pathname === '/inbox'}
          badge={openRequests.length}
        />
        <StripLink href="/tasks" label="All tasks" icon={CircleCheck} active={pathname === '/tasks'} />
        <StripLink href="/agents" label="Agents" icon={Users} active={pathname.startsWith('/agents')} />
      </div>
      <StripLink
        href="/settings/providers"
        label="Settings"
        icon={Settings}
        active={sectionOf(pathname) === 'settings'}
        className="mt-auto"
      />
    </nav>
  );
}

function MobileTabs({ section }: { section: AppSection }) {
  const { openRequests } = useShellData();
  const tabs = [...SECTIONS, { key: 'settings' as const, label: 'Settings', href: '/settings/providers', icon: Settings }];
  return (
    <nav
      aria-label="App"
      className="fixed inset-x-0 bottom-0 z-30 grid h-16 grid-cols-4 border-t border-line bg-white pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {tabs.map(({ key, label, href, icon: Icon }) => (
        <Link
          key={key}
          href={href}
          aria-current={section === key ? 'page' : undefined}
          className={cx(
            'relative flex flex-col items-center justify-center gap-1 text-[11px] font-medium',
            section === key ? 'text-accent-ink' : 'text-fg-2'
          )}
        >
          <Icon size={20} strokeWidth={1.75} />
          {label}
          {key === 'tasks' && openRequests.length > 0 && (
            <span className="absolute left-1/2 top-2 ml-2 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold text-white">
              {openRequests.length}
            </span>
          )}
        </Link>
      ))}
    </nav>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const section = sectionOf(pathname);
  const { agents } = useShellData();
  // The shell mounts only after the auth store rehydrates on the client, so storage is readable here.
  const [sidebarOpen, setSidebarOpen] = useState(() => window.localStorage.getItem(SIDEBAR_OPEN_KEY) !== 'closed');
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  // Filter rows change only the query string, so the pathname effect alone misses them.
  const closeDrawerOnLink = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('a')) setDrawerOpen(false);
  };

  const toggleSidebar = (open: boolean) => {
    setSidebarOpen(open);
    window.localStorage.setItem(SIDEBAR_OPEN_KEY, open ? 'open' : 'closed');
  };

  const sidebar = (onCollapse?: () => void) => (
    <Suspense fallback={null}>
      <Sidebar onCollapse={onCollapse} />
    </Suspense>
  );

  return (
    <AvatarRosterProvider agents={agents}>
      <div className="flex h-dvh overflow-hidden bg-white">
        <div className="hidden shrink-0 border-r border-line bg-side md:flex">
          {sidebarOpen ? sidebar(() => toggleSidebar(false)) : <CollapsedSidebar onExpand={() => toggleSidebar(true)} />}
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-2 md:hidden">
            <IconButton label="Open menu" onClick={() => setDrawerOpen(true)}>
              <Menu size={20} />
            </IconButton>
            <Link href="/tasks" aria-label="Home">
              <Logo size={18} wordmark />
            </Link>
            <Link
              href="/tasks/new"
              aria-label="New task"
              className="ml-auto grid h-8 w-8 place-items-center rounded-[10px] text-fg-2 hover:bg-chip"
            >
              <Plus size={20} />
            </Link>
          </div>
          {/* Pages own their scrolling: drag-and-drop lists allow only one scroll container around them. */}
          <main className="min-h-0 flex-1 overflow-hidden pb-16 md:pb-0">
            {children}
          </main>
        </div>

        {drawerOpen && (
          <div className="fixed inset-0 z-40 md:hidden">
            <div className="absolute inset-0 bg-black/30" onClick={() => setDrawerOpen(false)} aria-hidden />
            <div className="absolute inset-y-0 left-0 bg-side shadow-pop" onClickCapture={closeDrawerOnLink}>
              <IconButton label="Close menu" className="absolute right-3 top-3 z-10" onClick={() => setDrawerOpen(false)}>
                <X size={18} />
              </IconButton>
              {sidebar()}
            </div>
          </div>
        )}
        <MobileTabs section={section} />
      </div>
    </AvatarRosterProvider>
  );
}

/** Signed-in layout: sidebar and the page. */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <ShellDataProvider>
      <Frame>{children}</Frame>
    </ShellDataProvider>
  );
}
