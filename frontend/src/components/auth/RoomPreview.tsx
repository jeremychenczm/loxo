import type { CSSProperties, ReactNode } from 'react';
import { PersonAvatar } from '@/components/ui/Avatar';
import { creatureVectorSrc, type Creature } from '@/lib/avatars';
import { cx } from '@/lib/cx';

/** Entries arrive one after another, once, when the page first paints. */
const arrival = (step: number): CSSProperties => ({ animationDelay: `${250 + step * 450}ms` });

function AgentFace({ creature, size }: { creature: Creature; size: number }) {
  return (
    <img
      src={creatureVectorSrc(creature)}
      alt=""
      width={size}
      height={size}
      draggable={false}
      className="shrink-0 select-none object-contain"
      style={{ width: size, height: size }}
    />
  );
}

function Message({
  step,
  avatar,
  author,
  note,
  time,
  children,
}: {
  step: number;
  avatar: ReactNode;
  author: string;
  note?: string;
  time: string;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-2.5 motion-safe:animate-arrive" style={arrival(step)}>
      {avatar}
      <div className="min-w-0">
        <p className="text-small font-semibold">
          {author}
          {note && <span className="ml-1.5 text-meta font-normal text-fg-3">{note}</span>}
          <span className="ml-1.5 text-meta font-normal text-fg-3">{time}</span>
        </p>
        <p className="mt-0.5 text-[13.5px] leading-5 text-[#2B2B2B]">{children}</p>
      </div>
    </li>
  );
}

function PackageRow({ name, owner, agent, status }: { name: string; owner: string; agent: Creature; status: string }) {
  const building = status === 'Building';
  return (
    <div className="flex items-center gap-2.5 px-3 py-2.5 text-small">
      <span className="flex-1 font-medium">{name}</span>
      <span className="flex items-center gap-1">
        <PersonAvatar name={owner} size={22} />
        <AgentFace creature={agent} size={22} />
      </span>
      <span className={cx('flex w-[74px] items-center gap-1.5 text-meta', building ? 'text-accent-ink' : 'text-fg-2')}>
        <span className={cx('h-[7px] w-[7px] rounded-full', building ? 'bg-accent' : 'bg-[#C9CECB]')} />
        {status}
      </span>
    </div>
  );
}

/** The signed-out pages' right half: a sample task room on the accent color. Decoration only. */
export function RoomPreview() {
  return (
    <div aria-hidden className="relative hidden place-items-center overflow-hidden bg-accent px-14 py-12 lg:grid">
      <img
        src={creatureVectorSrc('pencil')}
        alt=""
        width={200}
        height={168}
        draggable={false}
        className="absolute bottom-[-80px] left-12 select-none motion-safe:animate-rise"
      />
      <div className="relative w-full max-w-[500px] pt-[70px]">
        <img
          src={creatureVectorSrc('laptop')}
          alt=""
          width={118}
          height={107}
          draggable={false}
          className="absolute right-10 top-0 select-none"
        />
        <div className="relative overflow-hidden rounded-2xl bg-white shadow-[0_2px_4px_rgba(0,40,35,0.10),0_24px_60px_rgba(0,40,35,0.28)]">
          <div className="flex items-center justify-between border-b border-line px-[18px] py-3.5">
            <div>
              <p className="text-ui font-semibold">Rate-limit the public API</p>
              <p className="text-meta text-fg-3">acme/api</p>
            </div>
            <div className="flex pl-1.5">
              {['Maya Kim', 'Jun Lee', 'Rosa Ortiz'].map((name) => (
                <PersonAvatar key={name} name={name} size={26} className="-ml-1.5 ring-2 ring-white" />
              ))}
            </div>
          </div>

          <ol className="flex flex-col gap-4 p-[18px]">
            <Message step={0} avatar={<PersonAvatar name="Maya Kim" size={34} />} author="Maya Kim" time="10:02">
              <span className="font-medium text-accent-ink">@Scout</span> where does request auth happen today?
            </Message>
            <Message
              step={1}
              avatar={<AgentFace creature="search" size={34} />}
              author="Scout"
              note="Maya's agent"
              time="10:03"
            >
              In <code className="rounded-[5px] bg-[#F3F4F3] px-[5px] py-px font-mono text-[12.5px]">src/middleware/auth.ts</code>.
              Every /v1 route passes through it, so the limiter can sit right after it.
            </Message>
            <li className="pl-11 text-[12.5px] leading-[18px] text-fg-2 motion-safe:animate-arrive" style={arrival(2)}>
              Jun confirmed the plan with 2 packages
            </li>
            <li className="ml-11 divide-y divide-line rounded-xl border border-line motion-safe:animate-arrive" style={arrival(3)}>
              <PackageRow name="Limiter middleware" owner="Maya Kim" agent="laptop" status="Building" />
              <PackageRow name="Redis counter store" owner="Jun Lee" agent="pencil" status="Merged" />
            </li>
            <Message step={4} avatar={<AgentFace creature="checklist" size={34} />} author="Reviewer" time="10:41">
              Reviewed the merged result. One finding: counters reset when the server restarts.
            </Message>
          </ol>

          <div className="mx-[18px] mb-[18px] rounded-xl border border-line-strong px-3.5 py-[11px] text-small text-fg-3">
            Ask an agent with @
          </div>
        </div>
      </div>
    </div>
  );
}
