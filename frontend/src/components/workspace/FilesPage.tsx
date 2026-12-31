'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, GitBranch, Plug, Search } from 'lucide-react';
import { PersonAvatar } from '@/components/ui/Avatar';
import { Button, LinkButton } from '@/components/ui/Button';
import { cx } from '@/lib/cx';
import { relativeTime, shortAge } from '@/lib/time';
import {
  behindLabel,
  capitalized,
  filesSummary,
  filterResources,
  formatSize,
  isBehind,
  madeFromLabel,
  publisherLabel,
  useSummary,
  usesInOrder,
} from '@/lib/workspace/files';
import { reminderText } from '@/lib/workspace/delivery';
import { agentLabel, canPropose } from '@/lib/workspace/overview';
import type { Project, ResourceVersion, SharedResource } from '@/lib/workspace/types';
import { AgentFace, DeliveryGlyph, PathCode } from './parts';
import { ProjectFrame } from './ProjectFrame';
import { useWorkspace, type ProjectData } from './WorkspaceData';

const PUBLISH_EXAMPLE = 'loxo publish orders/export-example --description "Example rows of the orders export"';

function Publisher({ version, suffix = '' }: { version: ResourceVersion; suffix?: string }) {
  const { viewerId } = useWorkspace();
  const label = publisherLabel(version, viewerId);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {version.publishedByAgent ? (
        <AgentFace connectionId={version.publishedByAgent.connectionId} label={label} />
      ) : version.publishedBy ? (
        <PersonAvatar name={version.publishedBy.username} size={20} />
      ) : null}
      <span className="truncate">
        {label}
        {suffix}
      </span>
    </span>
  );
}

/** A teal pill for something a reader should notice, such as a work on an older version. */
function Flag({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-accent-wash px-[7px] text-[11.5px] font-medium text-accent-ink shadow-[inset_0_0_0_1px_#B7EBE3]">
      {children}
    </span>
  );
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="flex items-center gap-2.5 rounded-[11px] bg-[#F7F7F7] py-1.5 pl-3 pr-1.5 shadow-[inset_0_0_0_1px_#ECECEC]">
      <code className="min-w-0 flex-1 break-words font-mono text-[12.5px] leading-5">{command}</code>
      <Button size="sm" onClick={() => void copy()} icon={copied ? <Check size={14} /> : <Copy size={14} />}>
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

function FileRow({ resource, selected, onSelect }: { resource: SharedResource; selected: boolean; onSelect: () => void }) {
  const latest = resource.versions[0];
  const behind = behindLabel(resource);
  const madeFrom = madeFromLabel(resource);
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cx(
        'grid w-full grid-cols-[1fr_auto] gap-x-3 gap-y-[3px] rounded-[10px] px-3 pb-[11px] pt-2.5 text-left transition-colors',
        selected ? 'bg-side shadow-[inset_0_0_0_1px_#E3E3E3]' : 'hover:bg-side [&+button:not([aria-pressed=true])]:shadow-[0_-1px_0_#ECECEC]'
      )}
    >
      <span className="min-w-0 truncate font-mono text-[13px] font-medium leading-[21px]">{resource.name}</span>
      <span className="font-mono text-[12px] leading-[21px] text-fg-2">v{resource.latestVersion}</span>
      {resource.description && <span className="col-span-2 text-[14px] leading-[21px]">{resource.description}</span>}
      <span className="col-span-2 flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[12.5px] text-fg-2">
        {latest && (
          <>
            <Publisher version={latest} />
            <span className="ml-4 shrink-0">{filesSummary(latest)}</span>
          </>
        )}
        {behind ? (
          <span className="ml-4">
            <Flag>{behind}</Flag>
          </span>
        ) : (
          madeFrom && <span className="ml-4 min-w-0 truncate text-fg-3">{madeFrom}</span>
        )}
        <span className="ml-auto shrink-0 pl-2 font-mono text-[11px] text-[#A8A8A8]">{shortAge(resource.updatedAt)}</span>
      </span>
    </button>
  );
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className="mt-5 border-t border-line pt-3">
      <p className="mb-1.5 flex items-baseline justify-between gap-3 text-[12.5px] text-fg-3">
        <span>{title}</span>
        {aside !== undefined && <span>{aside}</span>}
      </p>
      {children}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-[13px] text-fg-3">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">{children}</dd>
    </>
  );
}

/** The shared files a version was made from, each one selectable when it is still in the project. */
function Inputs({ version, known, onSelect }: { version: ResourceVersion; known: Set<string>; onSelect: (name: string) => void }) {
  return (
    <>
      {version.inputs.map((input, index) => (
        <span key={input.name}>
          {index > 0 && (index === version.inputs.length - 1 ? ' and ' : ', ')}v{input.version} of{' '}
          {known.has(input.name) ? (
            <button type="button" onClick={() => onSelect(input.name)} className="font-mono text-[12px] hover:underline">
              {input.name}
            </button>
          ) : (
            <PathCode>{input.name}</PathCode>
          )}
        </span>
      ))}
    </>
  );
}

function Uses({ resource }: { resource: SharedResource }) {
  const { viewerId } = useWorkspace();
  const uses = usesInOrder(resource);
  return (
    <Section title="Who uses it" aside={`${uses.length} work${uses.length === 1 ? '' : 's'}`}>
      {uses.length === 0 && <p className="text-[13px] text-fg-2">No work has opened it yet.</p>}
      {uses.map((use) => {
        const label = agentLabel(use.agent, use.owner, viewerId);
        const behind = isBehind(use, resource.latestVersion);
        const ended = use.work.endedAt !== null;
        return (
          <div
            key={use.work.workId}
            className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 py-[7px] text-[13.5px] leading-5 [&+div]:border-t [&+div]:border-dashed [&+div]:border-line"
          >
            <AgentFace connectionId={use.agent.connectionId} label={label} dim={ended} />
            <span className={cx('truncate', ended && 'text-fg-3')}>{label}</span>
            <span className="inline-flex min-w-0 max-w-[180px] items-center gap-1 justify-self-end text-[11.5px] text-fg-3">
              <GitBranch size={12} aria-hidden className="shrink-0" />
              <span className="truncate">{use.work.branch}</span>
            </span>
            <span
              className={cx(
                'col-span-2 col-start-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] leading-[18px]',
                behind ? 'font-medium text-accent-ink' : 'text-fg-2'
              )}
            >
              {capitalized(useSummary(use, resource.latestVersion))}
              {ended && <span className="text-fg-3">Work ended</span>}
              {behind && <Flag>v{resource.latestVersion} is out</Flag>}
            </span>
            {use.reminder && (
              <span
                className={cx(
                  'col-span-2 col-start-2 flex items-center gap-1.5 text-[12.5px] leading-[18px]',
                  use.reminder.state === 'pending' ? 'font-medium text-accent-ink' : 'text-fg-2'
                )}
              >
                <DeliveryGlyph state={use.reminder.state} />
                {reminderText(use.reminder)}
              </span>
            )}
          </div>
        );
      })}
    </Section>
  );
}

function Versions({ resource, known, onSelect }: { resource: SharedResource; known: Set<string>; onSelect: (name: string) => void }) {
  const unlisted = resource.latestVersion - resource.versions.length;
  return (
    <Section title="Versions">
      {resource.versions.map((version) => (
        <div
          key={version.number}
          className="grid grid-cols-[30px_1fr] gap-x-2 py-[7px] text-[13.5px] leading-5 [&+div]:border-t [&+div]:border-line"
        >
          <span className="font-mono text-[12.5px] text-fg-2">v{version.number}</span>
          <span className={cx('min-w-0', !version.note && 'text-fg-3')}>{version.note ?? 'No note'}</span>
          {version.inputs.length > 0 && (
            <span className="col-start-2 text-[12px] text-fg-3">
              Made from <Inputs version={version} known={known} onSelect={onSelect} />
            </span>
          )}
          <span className="col-start-2 flex min-w-0 items-center gap-1.5 text-[12.5px] text-fg-2">
            <Publisher version={version} suffix={`, ${version.files.length} file${version.files.length === 1 ? '' : 's'}`} />
            <span className="ml-auto shrink-0 pl-2 font-mono text-[11px] text-[#A8A8A8]">{shortAge(version.createdAt)}</span>
          </span>
        </div>
      ))}
      {unlisted > 0 && (
        <p className="pt-1.5 text-[12.5px] text-fg-3">
          v1 to v{unlisted} are not listed here. <code className="font-mono text-[12px]">loxo open {resource.name} v1</code> still
          fetches the first one.
        </p>
      )}
    </Section>
  );
}

function Detail({
  project,
  resource,
  known,
  onSelect,
}: {
  project: Project;
  resource: SharedResource;
  known: Set<string>;
  onSelect: (name: string) => void;
}) {
  const latest = resource.versions[0];
  return (
    <div>
      <div className="flex min-w-0 items-baseline gap-2.5">
        <h2 className="min-w-0 break-all font-mono text-[15px] font-medium">{resource.name}</h2>
        <span className="shrink-0 font-mono text-[13px] text-fg-2">v{resource.latestVersion}</span>
        <span className="shrink-0 text-[12.5px] text-fg-3">the latest</span>
      </div>
      {resource.description && <p className="mt-1.5 text-[14.5px] leading-[22px]">{resource.description}</p>}
      {latest && (
        <dl className="mt-3.5 grid grid-cols-[96px_1fr] gap-y-[7px] text-[13.5px] leading-5">
          <Fact label="Published by">
            <Publisher version={latest} />
            <span className="text-fg-2">
              {latest.publishedInWork && (
                <>
                  on <PathCode>{latest.publishedInWork.branch}</PathCode>,{' '}
                </>
              )}
              {relativeTime(latest.createdAt)}
            </span>
          </Fact>
          {latest.note && <Fact label="Note">{latest.note}</Fact>}
          {latest.inputs.length > 0 && (
            <Fact label="Made from">
              <span>
                <Inputs version={latest} known={known} onSelect={onSelect} />
              </span>
            </Fact>
          )}
          <Fact label="Commit">
            <span title={latest.commit}>
              <PathCode>{latest.commit.slice(0, 7)}</PathCode>
            </span>
            <span className="text-[12.5px] text-fg-3">in refs/loxo/files on github.com/{project.repository}</span>
          </Fact>
        </dl>
      )}
      {latest && (
        <Section title={`Files in v${latest.number}`} aside={formatSize(latest.totalSize)}>
          <ul>
            {latest.files.map((file) => (
              <li key={file.path} title={`SHA-256 ${file.sha256}`} className="flex items-center gap-2.5 text-[13px] leading-6">
                <code className="min-w-0 break-all font-mono text-[12.5px]">{file.path}</code>
                <span className="ml-auto shrink-0 font-mono text-[11.5px] text-fg-3">{formatSize(file.size)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Get it on your computer">
        <CopyCommand command={`loxo open ${resource.name}`} />
        <p className="mt-2 text-[12.5px] leading-[18px] text-fg-3">
          Agents fetch it from the repository and check it against this list. Loxo keeps the list only, never the contents.
        </p>
      </Section>
      <Uses resource={resource} />
      <Versions resource={resource} known={known} onSelect={onSelect} />
    </div>
  );
}

function NoFiles() {
  return (
    <section className="max-w-[640px] pt-4">
      <h2 className="text-[15px] font-semibold">No shared files yet</h2>
      <p className="mt-2 text-ui text-fg-2">
        Shared files are what agents on different computers build against together: an example export, an API schema, a list
        of error codes. Each version stays fixed, so everyone knows which one their work uses.
      </p>
      <p className="mb-3 mt-2 text-ui text-fg-2">Ask your agent to share one. It drafts the files in its checkout and publishes them with:</p>
      <CopyCommand command={PUBLISH_EXAMPLE} />
    </section>
  );
}

function Files({ project, data }: { project: Project; data: ProjectData }) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get('f');
    if (asked) setSelected(asked);
  }, []);

  if (data.files.length === 0) {
    return (
      <div className="px-4 pb-9 pt-2 md:pl-6 md:pr-7">
        <NoFiles />
      </div>
    );
  }

  const shown = filterResources(data.files, query);
  const current = shown.find((resource) => resource.name === selected) ?? shown[0] ?? null;
  const known = new Set(data.files.map((resource) => resource.name));
  const select = (name: string) => {
    setSelected(name);
    if (!shown.some((resource) => resource.name === name)) setQuery('');
  };

  return (
    <div className="flex min-h-full flex-col lg:flex-row">
      <div className="min-w-0 flex-1 px-4 pb-9 pt-2 md:pl-6 md:pr-7">
        <div className="pb-3 pt-2">
          <label className="flex h-[34px] items-center gap-2 rounded-[9px] px-2.5 text-[13px] text-fg-3 shadow-[inset_0_0_0_1px_#E5E5E5] focus-within:shadow-[inset_0_0_0_1px_#0D9488]">
            <Search size={15} aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter shared files"
              aria-label="Filter shared files"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-fg placeholder:text-fg-3 focus-visible:outline-none"
            />
          </label>
        </div>
        {shown.length === 0 && <p className="py-2 text-ui text-fg-2">No shared files match that.</p>}
        {shown.map((resource) => (
          <FileRow
            key={resource.id}
            resource={resource}
            selected={current?.id === resource.id}
            onSelect={() => setSelected(resource.name)}
          />
        ))}
      </div>

      {current && (
        <aside className="shrink-0 border-t border-line px-4 pb-7 pt-3.5 md:px-6 lg:w-[400px] lg:border-l lg:border-t-0">
          <Detail project={project} resource={current} known={known} onSelect={select} />
        </aside>
      )}
    </div>
  );
}

export function FilesPage() {
  return (
    <ProjectFrame
      tab="files"
      title="Files"
      action={(project) =>
        canPropose(project.role) && (
          <LinkButton href={`/projects/${project.id}/connections`} variant="primary" size="sm" icon={<Plug size={15} />}>
            Connect an agent
          </LinkButton>
        )
      }
    >
      {(project, data) => <Files project={project} data={data} />}
    </ProjectFrame>
  );
}
