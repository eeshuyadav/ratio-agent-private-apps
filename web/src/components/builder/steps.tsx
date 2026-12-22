import { BookOpen, Brain, FilePen, Loader2, Save, Sparkles, Terminal, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { Step, StepKind } from "@/lib/builder/steps";

const ICONS: Record<StepKind, typeof BookOpen> = { read: BookOpen, edit: FilePen, run: Terminal, memory: Save, skill: Sparkles, think: Brain, tool: Wrench };

export function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function StepList({ steps, now, since, lastEventAt }: { steps: readonly Step[]; now: number; since: number; lastEventAt: number }) {
  const latest = steps.length > 0 ? steps[steps.length - 1] : null;
  const earlier = steps.slice(0, -1).reverse();
  const LatestIcon = latest ? ICONS[latest.kind] : null;
  return (
    <div className="space-y-2 rounded-lg border bg-muted/30 p-3 text-sm" data-testid="step-list" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <Loader2 className="size-4 animate-spin text-primary" aria-hidden />
        <span className="font-medium text-foreground">Working on it</span>
        {since > 0 && <Badge variant="outline">{elapsed(now - since)}</Badge>}
        {lastEventAt > 0 && <span className="text-xs">{elapsed(now - lastEventAt)} since the last update</span>}
      </div>
      {latest && LatestIcon ? (
        <div className="flex items-center gap-2 pl-6 text-foreground" data-testid="step-latest">
          <LatestIcon className="size-4 shrink-0" aria-hidden />
          <span className="truncate">{latest.label}</span>
        </div>
      ) : (
        <p className="pl-6 text-xs text-muted-foreground">Building and testing can take up to 15 minutes per step. You can leave and come back.</p>
      )}
      {earlier.length > 0 && (
        <details className="pl-6 text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            {earlier.length} earlier step{earlier.length === 1 ? "" : "s"}
          </summary>
          <ul className="mt-1 space-y-0.5" data-testid="step-earlier">
            {earlier.map((s) => {
              const Icon = ICONS[s.kind];
              return (
                <li key={`${s.seq}-${s.at}`} className="flex items-center gap-2">
                  <Icon className="size-3 shrink-0" aria-hidden />
                  <span className="truncate">{s.label}</span>
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </div>
  );
}
