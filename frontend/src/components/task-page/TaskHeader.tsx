'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Copy, MoreHorizontal, PanelRight } from 'lucide-react';
import { Button, IconButton } from '@/components/ui/Button';
import { cx } from '@/lib/cx';

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
}

function TaskMenu({ items }: { items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const escape = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div ref={box} className="relative">
      <IconButton label="More actions" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}>
        <MoreHorizontal size={17} />
      </IconButton>
      {open && (
        <div role="menu" className="absolute right-0 top-10 z-30 w-52 rounded-xl border border-line bg-white p-1.5 shadow-pop">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className={cx(
                'flex h-9 w-full items-center rounded-lg px-2.5 text-left text-[13.5px] hover:bg-side',
                item.danger ? 'text-danger' : 'text-fg'
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function EditableTitle({ title, onSave }: { title: string; onSave: (title: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);

  const finish = (save: boolean) => {
    setEditing(false);
    const next = draft.trim();
    if (save && next && next !== title) onSave(next);
  };

  if (editing) {
    return (
      <input
        value={draft}
        autoFocus
        aria-label="Task title"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') finish(true);
          if (e.key === 'Escape') finish(false);
        }}
        className="h-8 min-w-0 flex-1 rounded-lg border border-accent bg-white px-2 text-ui font-semibold text-fg outline-none ring-2 ring-accent-soft focus-visible:outline-none"
      />
    );
  }
  return (
    <button
      type="button"
      title="Rename"
      onClick={() => {
        setDraft(title);
        setEditing(true);
      }}
      className="min-w-0 truncate rounded-lg px-1 -mx-1 text-left font-semibold text-fg hover:bg-chip"
    >
      {title}
    </button>
  );
}

export function TaskHeader({
  title,
  back,
  menu,
  onRename,
  onToggleDetails,
}: {
  title: string;
  back: { href: string; label: string };
  menu: MenuItem[];
  onRename: (title: string) => void;
  onToggleDetails: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <header className="flex h-14 shrink-0 items-center gap-2 pl-4 pr-3 text-ui text-fg-2 md:pl-6 md:pr-5">
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-2">
        <Link href={back.href} className="shrink-0 truncate hover:text-fg">
          {back.label}
        </Link>
        <ChevronRight size={14} className="shrink-0 text-fg-3" aria-hidden />
        <EditableTitle key={title} title={title} onSave={onRename} />
      </nav>
      <Button
        size="sm"
        icon={copied ? <Check size={14} /> : <Copy size={14} />}
        onClick={() => void copy()}
        className="hidden sm:inline-flex"
      >
        {copied ? 'Copied' : 'Copy link'}
      </Button>
      <IconButton label="Details" onClick={onToggleDetails} className="xl:hidden">
        <PanelRight size={17} />
      </IconButton>
      {menu.length > 0 && <TaskMenu items={menu} />}
    </header>
  );
}
