import { KeyRound } from 'lucide-react';
import { RUNTIME_LABELS, RUNTIMES, VENDORS_FOR_RUNTIME, type Agent } from '@/lib/agents';
import type { Vendor } from '@/lib/providers';

export function ProviderTile({ size = 28 }: { size?: number }) {
  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-[9px] bg-chip text-fg-2"
      style={{ width: size, height: size }}
    >
      <KeyRound size={Math.round(size * 0.5)} />
    </span>
  );
}

export function agentsUsing(agents: Agent[], providerId: string): Agent[] {
  return agents.filter((agent) => agent.providerId === providerId);
}

/** "Claude Code and Hosted API agents" for the runtimes that accept the vendor's keys. */
export function runtimesFor(vendor: Vendor): string {
  const labels = RUNTIMES.filter((runtime) => VENDORS_FOR_RUNTIME[runtime].includes(vendor)).map((r) => RUNTIME_LABELS[r]);
  return `${labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels[0]} agents`;
}

export function modelSummary(models: string[]): string {
  if (models.length === 0) return 'No models listed';
  const shown = models.slice(0, 2).join(', ');
  return models.length > 2 ? `${shown} +${models.length - 2}` : shown;
}
