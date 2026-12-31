'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LogOut } from 'lucide-react';
import { PersonAvatar } from '@/components/ui/Avatar';
import { useAuthStore } from '@/store/auth';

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
