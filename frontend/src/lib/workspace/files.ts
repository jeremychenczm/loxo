import { agentLabel, personLabel } from './overview';
import type { ResourceUse, ResourceVersion, SharedResource } from './types';

/** "a", "a and b", "a, b and c". */
function joined(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** "v1", "v1 and v2", "v1, v2 and v3", oldest first. */
export function versionList(numbers: readonly number[]): string {
  return joined([...new Set(numbers)].sort((a, b) => a - b).map((n) => `v${n}`));
}

/** "v1 of orders/export-example and v3 of api/orders-schema". */
export function inputsText(inputs: ResourceVersion['inputs']): string {
  return joined(inputs.map((input) => `v${input.version} of ${input.name}`));
}

/** Who published a version: a person's agent, or the person when the agent is unknown. */
export function publisherLabel(
  version: Pick<ResourceVersion, 'publishedBy' | 'publishedByAgent'>,
  viewerId: string | null
): string {
  if (version.publishedBy && version.publishedByAgent) return agentLabel(version.publishedByAgent, version.publishedBy, viewerId);
  return personLabel(version.publishedBy, viewerId);
}

/** "1 file, 640 B", "2 files, 1.8 KB". */
export function filesSummary(version: Pick<ResourceVersion, 'files' | 'totalSize'>): string {
  const count = version.files.length;
  return `${count} file${count === 1 ? '' : 's'}, ${formatSize(version.totalSize)}`;
}

/** Resources whose name or description contains every word of the query. */
export function filterResources(resources: readonly SharedResource[], query: string): SharedResource[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...resources];
  return resources.filter((resource) => {
    const text = `${resource.name} ${resource.description ?? ''}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Whether the work published the latest version while its recorded use is still an older one. */
const recordedBeforeOwnLatest = (use: ResourceUse, latestVersion: number) =>
  use.used.length > 0 && use.reliesOn < latestVersion && use.published.includes(latestVersion);

/**
 * What a work took of a resource, starting with a lowercase verb: "uses v1
 * for the import preview fixtures", "published v1 and v2", "opened v2". A work
 * that published the latest version but recorded an older use says that last:
 * "published v3, opened v2; still recorded as using v1 for the CSV parser".
 */
export function useSummary(use: ResourceUse, latestVersion: number): string {
  let recorded: string | null = null;
  if (use.used.length > 0) {
    const newest = Math.max(...use.used.map((entry) => entry.version));
    const purposes = use.used.filter((entry) => entry.version === newest).map((entry) => entry.purpose);
    recorded = `v${newest} for ${purposes.join('; ')}`;
  }
  const recordedLast = recordedBeforeOwnLatest(use, latestVersion);
  const parts: string[] = [];
  if (recorded && !recordedLast) parts.push(`uses ${recorded}`);
  if (use.published.length > 0) parts.push(`published ${versionList(use.published)}`);
  const openedOnly = use.opened.filter((n) => !use.published.includes(n) && !use.used.some((entry) => entry.version === n));
  if (openedOnly.length > 0) parts.push(`opened ${versionList(openedOnly)}`);
  const summary = parts.join(', ');
  return recordedLast ? `${summary}; still recorded as using ${recorded}` : summary;
}

export const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * An open work that relies on an older version than the latest. Opening a newer
 * version does not change what it relies on; a work that published the latest
 * itself is not flagged, and its summary says what it still records instead.
 * Ended works keep what they used.
 */
export const isBehind = (use: ResourceUse, latestVersion: number) =>
  use.work.endedAt === null && use.reliesOn < latestVersion && !use.published.includes(latestVersion);

export const behindUses = (resource: SharedResource) => resource.uses.filter((use) => isBehind(use, resource.latestVersion));

/** Open works behind on the resource first, then the other open works, then ended ones; recent first within each. */
export function usesInOrder(resource: SharedResource): ResourceUse[] {
  const rank = (use: ResourceUse) => (isBehind(use, resource.latestVersion) ? 0 : use.work.endedAt === null ? 1 : 2);
  return [...resource.uses].sort((a, b) => rank(a) - rank(b) || b.lastAt.localeCompare(a.lastAt));
}

/** "1 work on v1", "2 works on older versions"; null when every open work has the latest. */
export function behindLabel(resource: SharedResource): string | null {
  const behind = behindUses(resource);
  if (behind.length === 0) return null;
  const versions = new Set(behind.map((use) => use.reliesOn));
  const works = `${behind.length} work${behind.length === 1 ? '' : 's'}`;
  return versions.size === 1 ? `${works} on v${behind[0]!.reliesOn}` : `${works} on older versions`;
}

/** For the overview's list: who is still on an older version, when someone is. */
export function behindHint(resource: SharedResource, viewerId: string | null): string | null {
  const behind = behindUses(resource);
  if (behind.length === 0) return null;
  if (behind.length > 1) return `${behind.length} works still use older versions`;
  const [use] = behind;
  return `${agentLabel(use!.agent, use!.owner, viewerId)} still uses v${use!.reliesOn}`;
}

/** "made from v1 of orders/export-example", or how many shared files the latest version was made from. */
export function madeFromLabel(resource: SharedResource): string | null {
  const inputs = resource.versions[0]?.inputs ?? [];
  if (inputs.length === 0) return null;
  if (inputs.length === 1) return `made from v${inputs[0]!.version} of ${inputs[0]!.name}`;
  return `made from ${inputs.length} shared files`;
}

export interface WorkFileNote {
  /** The first word of the sentence, capitalized; the resource name follows it. */
  verb: string;
  name: string;
  rest: string;
  behind: boolean;
  /** Other shared files the work took, not shown. */
  others: number;
}

/**
 * The line a work's card shows about shared files: the one most worth a look,
 * a version it is behind on first, then the most recent.
 */
export function workFileNote(resources: readonly SharedResource[], workId: string): WorkFileNote | null {
  const entries = resources.flatMap((resource) =>
    resource.uses.filter((use) => use.work.workId === workId).map((use) => ({ resource, use }))
  );
  if (entries.length === 0) return null;
  const behindFirst = (entry: (typeof entries)[number]) => (isBehind(entry.use, entry.resource.latestVersion) ? 0 : 1);
  entries.sort((a, b) => behindFirst(a) - behindFirst(b) || b.use.lastAt.localeCompare(a.use.lastAt));
  const { resource, use } = entries[0]!;
  const behind = isBehind(use, resource.latestVersion);
  const [verb = '', ...words] = useSummary(use, resource.latestVersion).split(' ');
  const rest = words.join(' ') + (behind ? `. v${resource.latestVersion} is out.` : '');
  return { verb: capitalized(verb), name: resource.name, rest, behind, others: entries.length - 1 };
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
