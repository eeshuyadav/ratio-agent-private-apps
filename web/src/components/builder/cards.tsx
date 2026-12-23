"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

export type Option = { id: string; label: string };
export type Output =
  | { kind: "question"; questionId: string; text: string; options: Option[]; allowFreeText: boolean; multiSelect?: boolean; why: string }
  | {
      kind: "plan_card";
      cardId: string;
      planHash: string;
      title: string;
      shopperSees: string[];
      merchantControls: string[];
      storeData: { reads: string[]; changes: string[] };
      wontDo: string[];
      acceptance: { id: string; text: string }[];
      scopes: string[];
    }
  | { kind: "progress"; text: string }
  | { kind: "preview"; url: string; expiresAt: string }
  | { kind: "test_report"; passed: boolean; items: { name: string; type: string; result: "pass" | "fail"; screenshots: string[]; note?: string }[] }
  | { kind: "publish_card"; cardId: string; version: string; versionHash: string; goesLive: string[]; canAccess: string[] }
  | { kind: "install_ready"; version: string; installUrl?: string }
  | { kind: "done"; summary: string; changes: string[]; version: string | null }
  | { kind: "problem"; code: string; what: string; next: string; retrying: boolean; limit?: "budget"; options?: Option[] };

export type Actions = {
  busy: boolean;
  answer: (q: Extract<Output, { kind: "question" }>, optionIds: string[], text: string | null, label: string) => void;
  decide: (cardId: string, hash: string, decision: "approve" | "reject") => void;
  resume: (text: string) => void;
  retry: (text: string) => void;
};

function List({ label, items }: { label: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <ul className="list-disc space-y-0.5 pl-5 text-sm">
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </div>
  );
}

function Link({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-sm underline underline-offset-4 break-all">
      {children}
    </a>
  );
}

function QuestionCard({ o, open, act }: { o: Extract<Output, { kind: "question" }>; open: boolean; act: Actions }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState("");
  const labels = (ids: string[]) => o.options.filter((x) => ids.includes(x.id)).map((x) => x.label).join(", ");
  const submit = (ids: string[]) => act.answer(o, ids, text.trim() || null, labels(ids));
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{o.text}</CardTitle>
        <CardDescription>{o.why}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {o.options.map((x) =>
            o.multiSelect ? (
              <Button
                key={x.id}
                variant={picked.includes(x.id) ? "default" : "outline"}
                disabled={!open || act.busy}
                onClick={() => setPicked((p) => (p.includes(x.id) ? p.filter((y) => y !== x.id) : [...p, x.id]))}
              >
                {x.label}
              </Button>
            ) : (
              <Button key={x.id} variant="outline" disabled={!open || act.busy} onClick={() => submit([x.id])}>
                {x.label}
              </Button>
            ),
          )}
        </div>
        {open && o.allowFreeText && (
          <div className="flex gap-2">
            <Textarea
              rows={2}
              value={text}
              placeholder="Or type your own answer"
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                if (!act.busy && (text.trim() || picked.length > 0)) submit(picked);
              }}
            />
            <Button disabled={act.busy || (!text.trim() && picked.length === 0)} onClick={() => submit(picked)}>
              Send
            </Button>
          </div>
        )}
        {open && o.multiSelect && !o.allowFreeText && (
          <Button disabled={act.busy || picked.length === 0} onClick={() => submit(picked)}>
            Send
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function PlanCard({ o, open, act }: { o: Extract<Output, { kind: "plan_card" }>; open: boolean; act: Actions }) {
  return (
    <Card size="sm" className={open ? "ring-2 ring-primary/40" : ""}>
      <CardHeader>
        <CardDescription>Plan for your approval</CardDescription>
        <CardTitle>{o.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <List label="What shoppers see" items={o.shopperSees} />
        <List label="What you control" items={o.merchantControls} />
        <List label="Store data it reads" items={o.storeData.reads} />
        <List label="Store data it changes" items={o.storeData.changes.length ? o.storeData.changes : ["Nothing"]} />
        <List label="It will not" items={o.wontDo} />
        <List label="Done when" items={o.acceptance.map((a) => `${a.id}: ${a.text}`)} />
        <div className="space-y-1">
          <div className="text-xs font-medium text-muted-foreground">Permissions</div>
          <div className="flex flex-wrap gap-1">
            {o.scopes.map((s) => (
              <Badge key={s} variant="outline">
                {s}
              </Badge>
            ))}
          </div>
        </div>
        {open && (
          <div className="flex gap-2 pt-1">
            <Button disabled={act.busy} onClick={() => act.decide(o.cardId, o.planHash, "approve")}>
              Approve
            </Button>
            <Button variant="outline" disabled={act.busy} onClick={() => act.decide(o.cardId, o.planHash, "reject")}>
              Change
            </Button>
          </div>
        )}
        <div className="font-mono text-[10px] text-muted-foreground">plan {o.planHash.slice(0, 12)}</div>
      </CardContent>
    </Card>
  );
}

function PublishCard({ o, open, act }: { o: Extract<Output, { kind: "publish_card" }>; open: boolean; act: Actions }) {
  return (
    <Card size="sm" className={open ? "ring-2 ring-primary/40" : ""}>
      <CardHeader>
        <CardDescription>Ready to publish</CardDescription>
        <CardTitle>Version {o.version}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <List label="What goes live" items={o.goesLive} />
        <List label="What it can access" items={o.canAccess} />
        {open && (
          <div className="flex gap-2 pt-1">
            <Button disabled={act.busy} onClick={() => act.decide(o.cardId, o.versionHash, "approve")}>
              Publish
            </Button>
            <Button variant="outline" disabled={act.busy} onClick={() => act.decide(o.cardId, o.versionHash, "reject")}>
              Not yet
            </Button>
          </div>
        )}
        <div className="font-mono text-[10px] text-muted-foreground">version {o.versionHash.slice(0, 12)}</div>
      </CardContent>
    </Card>
  );
}

function ProblemCard({ o, open, terminal, act }: { o: Extract<Output, { kind: "problem" }>; open: boolean; terminal: boolean; act: Actions }) {
  const pause = o.limit === "budget";
  return (
    <Card size="sm" className="ring-destructive/30">
      <CardHeader>
        <div className="flex items-center gap-2">
          <Badge variant={pause ? "secondary" : "destructive"}>{pause ? "paused" : o.code.replace(/_/g, " ")}</Badge>
          {o.retrying && <Badge variant="outline">retrying</Badge>}
        </div>
        <CardTitle>{o.what}</CardTitle>
        <CardDescription>{o.next}</CardDescription>
      </CardHeader>
      {((pause && open) || (terminal && o.options?.length)) && (
        <CardContent className="flex flex-wrap gap-2">
          {pause && open && (
            <Button disabled={act.busy} onClick={() => act.resume("continue")}>
              Continue
            </Button>
          )}
          {o.options?.map((x) => (
            <Button key={x.id} variant="outline" disabled={act.busy} onClick={() => (pause ? act.resume(x.label) : act.retry(x.label))}>
              {x.label}
            </Button>
          ))}
        </CardContent>
      )}
    </Card>
  );
}

export function OutputView({ o, open, terminal, act }: { o: Output; open: boolean; terminal: boolean; act: Actions }) {
  switch (o.kind) {
    case "question":
      return <QuestionCard o={o} open={open} act={act} />;
    case "plan_card":
      return <PlanCard o={o} open={open} act={act} />;
    case "publish_card":
      return <PublishCard o={o} open={open} act={act} />;
    case "problem":
      return <ProblemCard o={o} open={open} terminal={terminal} act={act} />;
    case "progress":
      return (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="inline-block size-1.5 rounded-full bg-muted-foreground/60" />
          {o.text}
        </div>
      );
    case "preview":
      return (
        <div className="rounded-lg border p-3 text-sm">
          <div className="mb-1 text-xs text-muted-foreground">Preview, until {new Date(o.expiresAt).toLocaleString()}</div>
          <Link href={o.url}>{o.url}</Link>
        </div>
      );
    case "test_report":
      return (
        <Card size="sm">
          <CardHeader>
            <div className="flex items-center gap-2">
              <CardTitle>Test report</CardTitle>
              <Badge variant={o.passed ? "secondary" : "destructive"}>{o.passed ? "passed" : "failed"}</Badge>
            </div>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2">
              {o.items.map((it, i) => (
                <li key={i} className="text-sm">
                  <div className="flex items-center gap-2">
                    <span className={it.result === "pass" ? "text-green-700" : "text-destructive"}>{it.result === "pass" ? "pass" : "fail"}</span>
                    <span>{it.name}</span>
                    <span className="text-xs text-muted-foreground">{it.type}</span>
                  </div>
                  {it.note && <div className="pl-10 text-xs text-muted-foreground">{it.note}</div>}
                  {it.screenshots.length > 0 && (
                    <div className="flex flex-wrap gap-2 pl-10">
                      {it.screenshots.map((s, j) => (
                        <Link key={s} href={s}>
                          screenshot {j + 1}
                        </Link>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      );
    case "install_ready":
      return (
        <div className="rounded-lg border p-3 text-sm">
          Version {o.version} is ready to install on your store.{" "}
          {o.installUrl && <Link href={o.installUrl}>Install it</Link>}
        </div>
      );
    case "done":
      return (
        <Card size="sm" className="ring-green-700/30">
          <CardHeader>
            <div className="flex items-center gap-2">
              <Badge variant="secondary">done</Badge>
              {o.version && <Badge variant="outline">v{o.version}</Badge>}
            </div>
            <CardTitle>{o.summary}</CardTitle>
          </CardHeader>
          {o.changes.length > 0 && (
            <CardContent>
              <List label="Changes" items={o.changes} />
            </CardContent>
          )}
        </Card>
      );
  }
}
