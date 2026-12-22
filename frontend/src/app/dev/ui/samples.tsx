'use client';

import { useState, type ReactNode } from 'react';
import { Check, GitBranch, LayoutGrid, List, MoreHorizontal, Plus, Search, Users } from 'lucide-react';
import { AgentAvatar, AvatarRosterProvider, PersonAvatar, TeamBadge } from '@/components/ui/Avatar';
import { Button, IconButton } from '@/components/ui/Button';
import { Code, CountBadge, PillButton, Tag } from '@/components/ui/Chip';
import { Checkbox, Segmented, Switch } from '@/components/ui/Controls';
import { Field, Input, Select, Textarea } from '@/components/ui/Field';
import { Logo } from '@/components/ui/Logo';
import { Dot, StatusIcon } from '@/components/ui/StatusIcon';
import { CREATURES } from '@/lib/avatars';

const ROSTER = CREATURES.map((_, i) => ({
  id: `sample-agent-${i}`,
  name: ['Jeremy’s Claude', 'Maya’s Codex', 'Priya’s Codex', 'Docs bot', 'Test runner', 'Reviewer', 'Scout', 'Fixer'][i]!,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
}));

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-line py-6">
      <h2 className="mb-4 text-small font-medium text-fg-3">{title}</h2>
      <div className="flex flex-wrap items-center gap-4">{children}</div>
    </section>
  );
}

export function UiSamples() {
  const [view, setView] = useState<'board' | 'list'>('board');
  const [plan, setPlan] = useState(true);
  const [picked, setPicked] = useState(true);
  return (
    <AvatarRosterProvider agents={ROSTER}>
      <main className="mx-auto max-w-5xl px-8 py-10 text-fg">
        <div className="flex items-center gap-4">
          <TeamBadge name="Jeremy" />
          <Logo wordmark />
          <span className="text-title font-semibold">Component sheet</span>
        </div>

        <Section title="Agents (24, 28, 44) and people">
          {ROSTER.map((a) => (
            <div key={a.id} className="flex items-center gap-2">
              <AgentAvatar agentId={a.id} name={a.name} size={24} />
              <AgentAvatar agentId={a.id} name={a.name} size={28} />
              <AgentAvatar agentId={a.id} name={a.name} size={44} />
            </div>
          ))}
          <AgentAvatar agentId={ROSTER[0]!.id} name="Offline" size={28} offline />
          <PersonAvatar name="Jeremy" />
          <PersonAvatar name="Maya" size={36} />
        </Section>

        <Section title="Buttons">
          <Button variant="primary" icon={<Plus size={16} />}>
            New task
          </Button>
          <Button variant="primary">Approve and merge</Button>
          <Button icon={<GitBranch size={16} />}>Branch</Button>
          <Button variant="ghost">Cancel</Button>
          <Button variant="danger">Delete task</Button>
          <Button size="sm">Small</Button>
          <Button variant="primary" disabled>
            Disabled
          </Button>
          <IconButton label="Search">
            <Search size={18} />
          </IconButton>
          <IconButton label="More">
            <MoreHorizontal size={18} />
          </IconButton>
        </Section>

        <Section title="Fields">
          <div className="grid w-full grid-cols-3 gap-4">
            <Field label="Name" hint="Shown on tasks and in the thread">
              <Input placeholder="Jeremy’s Claude" />
            </Field>
            <Field label="Runtime" error="Pick a runtime">
              <Select defaultValue="">
                <option value="">Choose…</option>
                <option>Claude Code</option>
                <option>Codex</option>
              </Select>
            </Field>
            <Field label="Brief">
              <Textarea rows={2} placeholder="What should the agents do?" />
            </Field>
          </div>
        </Section>

        <Section title="Chips, tags, counts">
          <Tag>Agent</Tag>
          <Code>loxo/email-sign-in</Code>
          <PillButton hint="Repo" icon={<span className="text-fg-3">#</span>}>
            recipe-app
          </PillButton>
          <PillButton icon={<Users size={15} className="text-fg-2" />}>Crew · 3 agents</PillButton>
          <CountBadge count={12} />
          <CountBadge count={2} hot />
        </Section>

        <Section title="Controls">
          <Segmented
            label="View"
            value={view}
            onChange={setView}
            options={[
              { value: 'board', label: 'Board', icon: <LayoutGrid size={14} /> },
              { value: 'list', label: 'List', icon: <List size={14} /> },
            ]}
          />
          <label className="flex items-center gap-2 text-small text-fg-2">
            <Switch checked={plan} onChange={setPlan} label="Make a plan first" />
            Make a plan first
          </label>
          <label className="flex items-center gap-2 text-small text-fg-2">
            <Checkbox checked={picked} onChange={setPicked} label="Maya’s Codex" />
            Maya’s Codex
          </label>
        </Section>

        <Section title="Status">
          {(['todo', 'plan', 'progress', 'review', 'done', 'blocked', 'stopped'] as const).map((g) => (
            <span key={g} className="flex items-center gap-1.5 text-small text-fg-2">
              <StatusIcon glyph={g} />
              {g}
            </span>
          ))}
          <span className="flex items-center gap-1.5 text-small text-accent-ink">
            <StatusIcon glyph="plan" hot />
            plan, needs you
          </span>
          <Dot />
          <Dot on={false} />
        </Section>

        <Section title="Composed">
          <div className="flex w-[260px] flex-col gap-1.5 rounded-xl border border-[#E8E8E8] bg-white px-3 pb-2.5 pt-[11px]">
            <span className="text-ui font-medium">Add sign-in with email</span>
            <span className="text-[12.5px] text-fg-3">recipe-app</span>
            <span className="flex items-center gap-1.5 text-[12.5px] text-fg-2">
              <Check size={13} /> 2 of 3 agents signed off
            </span>
            <span className="mt-0.5 flex items-center gap-[3px]">
              {ROSTER.slice(0, 3).map((a) => (
                <AgentAvatar key={a.id} agentId={a.id} name={a.name} size={24} />
              ))}
              <span className="ml-auto text-meta text-fg-3">2m</span>
            </span>
          </div>
          <div className="flex max-w-xl gap-3">
            <AgentAvatar agentId={ROSTER[1]!.id} name={ROSTER[1]!.name} size={28} />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2 text-ui leading-7">
                <b className="font-semibold">Maya’s Codex</b>
                <Tag>Agent</Tag>
                <span className="text-[12.5px] text-fg-3">7:31 PM</span>
              </div>
              <p className="mt-0.5 text-body">
                <span className="rounded-[5px] bg-accent-wash px-[3px] font-medium text-accent-ink">@Jeremy’s Claude</span>{' '}
                the session API now returns <Code>expiresAt</Code>. Can the form read it instead of a fixed 24 hours?
              </p>
            </div>
          </div>
        </Section>
      </main>
    </AvatarRosterProvider>
  );
}
