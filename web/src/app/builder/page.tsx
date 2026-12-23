"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OutputView, type Actions, type Output } from "@/components/builder/cards";
import { elapsed, StepList } from "@/components/builder/steps";
import { addStep, stepOf, type Step } from "@/lib/builder/steps";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type TaskSummary = {
  taskId: string;
  appId: string;
  state: string;
  updatedAt?: string;
  waitingFor: string | null;
  paused: boolean;
  intent?: string;
  title: string;
  version: string | null;
};
type App = { appId: string; title: string; liveVersion: string | null; latest: TaskSummary; tasks: TaskSummary[] };
type Merchant = { storeId: string; userId: string };
type Turn = { afterSeq: number; text: string; at: number };
type Entry = { seq: number; output: Output };
type Conn = "idle" | "connecting" | "live" | "reconnecting" | "ended" | "error";
type TraceTurn = {
  turnId: string;
  phase: string;
  startedAt: number;
  durationMs: number;
  outcome: string;
  failure: string | null;
  sandbox: string | null;
  tools: number;
  denials: number;
  costUsd: number | null;
  events: { ms: number; kind: string; detail?: string }[];
};

const API = "/api/builder";
const TERMINAL = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
const OPENABLE = new Set(["question", "plan_card", "publish_card", "problem"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ERRORS: Record<string, string> = {
  a2a_unreachable: "The builder is not reachable right now. Try again in a moment.",
  app_busy: "This app is already being worked on.",
  card_closed: "That card is no longer open.",
  hash_mismatch: "That card changed. Review the latest one.",
  approval_signature_required: "Use the buttons on the card to approve.",
  task_ended: "This conversation has ended.",
  rate_limited: "Too many requests. Try again in a moment.",
  too_many_streams: "This app is open in too many tabs.",
  signed_out: "Your session ended. Sign in again.",
  invalid_store: "Enter a valid store id.",
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, { headers: { "content-type": "application/json" }, cache: "no-store", ...init });
  const body = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(ERRORS[body.error ?? ""] ?? body.error ?? `HTTP ${r.status}`);
  return body;
}

function taskLabel(t: { state: string; paused?: boolean; waitingFor?: string | null }): { text: string; variant: "default" | "secondary" | "destructive" | "outline" } {
  switch (t.state) {
    case "TASK_STATE_SUBMITTED":
    case "TASK_STATE_WORKING":
      return { text: "Building", variant: "outline" };
    case "TASK_STATE_INPUT_REQUIRED":
      return { text: t.paused ? "Paused, waiting for you" : "Waiting for you", variant: "default" };
    case "TASK_STATE_COMPLETED":
      return { text: "Done", variant: "secondary" };
    case "TASK_STATE_CANCELED":
      return { text: "Stopped", variant: "outline" };
    case "TASK_STATE_FAILED":
    case "TASK_STATE_REJECTED":
      return { text: "Needs attention", variant: "destructive" };
    default:
      return { text: "Starting", variant: "outline" };
  }
}

function SignIn({ defaultStoreId, onDone }: { defaultStoreId: string; onDone: (m: Merchant) => void }) {
  const [storeId, setStoreId] = useState(defaultStoreId);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    try {
      const r = await api<{ merchant: Merchant }>("/session", { method: "POST", body: JSON.stringify({ storeId: storeId.trim() }) });
      onDone(r.merchant);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="flex min-h-screen items-center justify-center p-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Build an app for your store</CardTitle>
          <CardDescription>Sign in with your store to start.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="store">Store id (mid)</Label>
            <Input id="store" value={storeId} onChange={(e) => setStoreId(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void submit()} />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button className="w-full" disabled={!storeId.trim()} onClick={() => void submit()}>
            Continue
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

export default function BuilderPage() {
  const [merchant, setMerchant] = useState<Merchant | null | undefined>(undefined);
  const [defaultStoreId, setDefaultStoreId] = useState("");
  const [apps, setApps] = useState<App[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [newForApp, setNewForApp] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [state, setState] = useState("");
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [appId, setAppId] = useState<string | null>(null);
  const [conn, setConn] = useState<Conn>("idle");
  const [lastEventAt, setLastEventAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const pendingNote = useRef<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [trace, setTrace] = useState<TraceTurn[] | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [workingSince, setWorkingSince] = useState(0);
  const lastSeq = useRef(0);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api<{ merchant: Merchant | null; defaultStoreId: string }>("/session").then(
      (r) => {
        setMerchant(r.merchant);
        setDefaultStoreId(r.defaultStoreId);
      },
      () => setMerchant(null),
    );
  }, []);

  const refreshApps = useCallback(async () => {
    try {
      const r = await api<{ apps: App[] }>("/tasks");
      setApps(r.apps);
    } catch (e) {
      const msg = (e as Error).message;
      if (msg === ERRORS.signed_out) setMerchant(null);
      else setError(msg);
    }
  }, []);

  const refreshTask = useCallback(async (id: string) => {
    try {
      const r = await api<{ task: TaskSummary; turns: Turn[] }>(`/tasks/${id}`);
      setTurns(r.turns);
      setAppId(r.task.appId);
      setPaused(r.task.paused);
    } catch {}
  }, []);

  useEffect(() => {
    if (!merchant) return;
    const first = setTimeout(() => void refreshApps(), 0);
    const t = setInterval(() => void refreshApps(), 8000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [merchant, refreshApps]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const select = useCallback((id: string | null) => {
    lastSeq.current = 0;
    setEntries([]);
    setTurns([]);
    setState("");
    setWaitingFor(null);
    setPaused(false);
    setAppId(null);
    setTrace(null);
    setSteps([]);
    setWorkingSince(0);
    setCurrent(id);
  }, []);

  useEffect(() => {
    if (!current) return;
    const t = setTimeout(() => void refreshTask(current), 0);
    return () => clearTimeout(t);
  }, [current, refreshTask]);

  useEffect(() => {
    if (!current) return;
    const ctl = new AbortController();
    let stopped = false;
    const handle = (id: string | null, result: any) => {
      const seq = id ? Number(id) : 0;
      if (seq > lastSeq.current) lastSeq.current = seq;
      setLastEventAt(Date.now());
      if (result?.task) {
        const t = result.task;
        if (t.metadata?.builder?.snapshot !== "as-of-cursor") setState(t.status?.state ?? "");
        setWaitingFor(t.metadata?.builder?.waitingFor ?? null);
        setPaused(Boolean(t.metadata?.builder?.paused));
        setAppId(t.metadata?.builder?.appId ?? t.contextId);
      } else if (result?.statusUpdate) {
        const step = stepOf(result);
        if (step) {
          setSteps((ss) => addStep(ss, step));
          return;
        }
        setState(result.statusUpdate.status?.state ?? "");
        setWaitingFor(result.statusUpdate.metadata?.builder?.waitingFor ?? null);
      } else if (result?.artifactUpdate) {
        const output = result.artifactUpdate.artifact?.parts?.[0]?.data as Output | undefined;
        if (output?.kind) setEntries((es) => (es.some((e) => e.seq === seq) ? es : [...es, { seq, output }]));
      }
    };
    void (async () => {
      let backoff = 1000;
      while (!stopped) {
        setConn(lastSeq.current > 0 ? "reconnecting" : "connecting");
        let terminal = false;
        try {
          const res = await fetch(`${API}/tasks/${current}/stream`, { headers: { "last-event-id": String(lastSeq.current) }, signal: ctl.signal, cache: "no-store" });
          if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
            const b = (await res.json().catch(() => ({}))) as { error?: string };
            if (b.error === "task_ended") {
              setConn("ended");
              return;
            }
            if (b.error === "signed_out") {
              setMerchant(null);
              return;
            }
            setConn("error");
            setError(ERRORS[b.error ?? ""] ?? b.error ?? `HTTP ${res.status}`);
          } else {
            setConn("live");
            setError(null);
            backoff = 1000;
            const reader = (res.body as ReadableStream<Uint8Array>).getReader();
            const dec = new TextDecoder();
            let buf = "";
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let at: number;
              while ((at = buf.indexOf("\n\n")) >= 0) {
                const block = buf.slice(0, at);
                buf = buf.slice(at + 2);
                if (block.startsWith(":")) continue;
                let id: string | null = null;
                let data = "";
                for (const line of block.split("\n")) {
                  if (line.startsWith("id: ")) id = line.slice(4);
                  else if (line.startsWith("data: ")) data += line.slice(6);
                }
                if (!data) continue;
                const result = (JSON.parse(data) as { result?: any }).result;
                handle(id, result);
                const st = result?.statusUpdate?.status?.state;
                if (st && TERMINAL.has(st)) terminal = true;
              }
            }
            if (terminal) {
              setConn("ended");
              void refreshApps();
              return;
            }
          }
        } catch {
          if (stopped) return;
        }
        if (stopped) return;
        setConn("reconnecting");
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 15000);
      }
    })();
    return () => {
      stopped = true;
      ctl.abort();
    };
  }, [current, nonce, refreshApps]);

  const working = state === "TASK_STATE_WORKING" || state === "TASK_STATE_SUBMITTED";

  useEffect(() => {
    const t = setTimeout(() => {
      if (working) setWorkingSince((w) => w || Date.now());
      else {
        setWorkingSince(0);
        setSteps([]);
      }
    }, 0);
    return () => clearTimeout(t);
  }, [working]);

  useEffect(() => {
    if (!appId) return;
    let stop = false;
    const load = async () => {
      try {
        const r = await api<{ available: boolean; turns?: TraceTurn[] }>(`/trace/${appId}`);
        if (!stop) setTrace(r.available ? (r.turns ?? []) : null);
      } catch {}
    };
    void load();
    const t = working ? setInterval(() => void load(), 5000) : undefined;
    return () => {
      stop = true;
      if (t) clearInterval(t);
    };
  }, [appId, working, entries.length]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries.length, turns.length]);

  const terminal = TERMINAL.has(state);
  const openSeq = useMemo(() => {
    if (state !== "TASK_STATE_INPUT_REQUIRED") return -1;
    for (let i = entries.length - 1; i >= 0; i--) if (OPENABLE.has(entries[i].output.kind)) return entries[i].seq;
    return -1;
  }, [entries, state]);

  const openEntry = useMemo(() => entries.find((e) => e.seq === openSeq) ?? null, [entries, openSeq]);

  const thread = useMemo(() => {
    const items: { key: string; sort: number; sub: number; entry?: Entry; turn?: Turn }[] = [];
    for (const e of entries) items.push({ key: `e${e.seq}`, sort: e.seq, sub: 0, entry: e });
    turns.forEach((t, i) => items.push({ key: `t${i}`, sort: t.afterSeq, sub: 1, turn: t }));
    return items.sort((a, b) => a.sort - b.sort || a.sub - b.sub);
  }, [entries, turns]);

  const run = useCallback(
    async (fn: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await fn();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
        void refreshApps();
        if (current) void refreshTask(current);
      }
    },
    [current, refreshApps, refreshTask],
  );

  const optimistic = (t: string) => setTurns((ts) => [...ts, { afterSeq: lastSeq.current, text: t, at: Date.now() }]);

  const start = (requestText: string, forApp: string | null) =>
    run(async () => {
      const r = await api<{ taskId: string }>("/tasks", { method: "POST", body: JSON.stringify({ kind: "new_request", text: requestText, ...(forApp ? { appId: forApp } : {}) }) });
      setText("");
      setNewForApp(null);
      select(r.taskId);
    });

  const act: Actions = {
    busy,
    answer: (q, optionIds, t, label) =>
      run(async () => {
        await api("/tasks", { method: "POST", body: JSON.stringify({ kind: "answer", taskId: current, questionId: q.questionId, optionIds, ...(t ? { text: t } : {}), label }) });
        optimistic([label, t].filter(Boolean).join(": "));
      }),
    decide: (cardId, hash, decision) =>
      run(async () => {
        await api("/approve", { method: "POST", body: JSON.stringify({ taskId: current, cardId, hash, decision }) });
      }),
    resume: (t) =>
      run(async () => {
        await api("/tasks", { method: "POST", body: JSON.stringify({ kind: "continue", taskId: current, text: t }) });
        optimistic(t === "continue" ? "Continue" : t);
      }),
    retry: (t) => void start(t, appId),
  };

  const answerQuestion = act.answer;
  useEffect(() => {
    const note = pendingNote.current;
    if (!note || busy || waitingFor !== "answer" || openEntry?.output.kind !== "question") return;
    pendingNote.current = null;
    answerQuestion(openEntry.output, [], note, "");
  }, [busy, waitingFor, openEntry, answerQuestion]);

  const say = (t: string) => {
    const o = openEntry?.output;
    if (terminal && appId) return void start(t, appId);
    if (waitingFor === "answer" && o?.kind === "question") {
      setText("");
      return act.answer(o, [], t, "");
    }
    if (waitingFor === "approval" && (o?.kind === "plan_card" || o?.kind === "publish_card")) {
      setText("");
      pendingNote.current = t;
      optimistic(t);
      return act.decide(o.cardId, o.kind === "plan_card" ? o.planHash : o.versionHash, "reject");
    }
    if (waitingFor === "continue") {
      setText("");
      return act.resume(t);
    }
  };

  const cancel = () =>
    run(async () => {
      await api(`/tasks/${current}`, { method: "DELETE" });
    });

  const signOut = async () => {
    await api("/session", { method: "DELETE" }).catch(() => undefined);
    select(null);
    setApps([]);
    setMerchant(null);
  };

  if (merchant === undefined) return <div className="p-6 text-sm text-muted-foreground">Loading...</div>;
  if (merchant === null) return <SignIn defaultStoreId={defaultStoreId} onDone={setMerchant} />;

  const currentApp = apps.find((a) => a.tasks.some((t) => t.taskId === current));
  const composing = !current || newForApp !== null;
  const latestTrace = trace && trace.length > 0 ? trace[trace.length - 1] : null;
  const label = state ? taskLabel({ state, paused, waitingFor }) : null;
  const canSay = (terminal && !!appId) || waitingFor === "answer" || waitingFor === "approval" || waitingFor === "continue";
  const sayHint = terminal
    ? "Ask for a change, for example: make the note bold"
    : waitingFor === "answer"
      ? "Pick an answer above, or type your own"
      : waitingFor === "approval"
        ? "Tap Approve, or type what to change"
        : waitingFor === "continue"
          ? "Type continue, or tell it what to focus on"
          : "You can type once this step finishes";
  const sayNote = terminal
    ? "Your message starts a change on this app. Nothing goes live until you approve it."
    : waitingFor === "approval"
      ? "Sending a message here asks for changes to this card instead of approving it."
      : working
        ? "Working on it. We will let you know when we need you."
        : "";

  return (
    <div className="flex h-screen min-h-0 flex-col">
      <header className="flex items-center justify-between border-b px-6 py-3">
        <div>
          <h1 className="text-lg font-semibold">Build an app for your store</h1>
          <p className="text-xs text-muted-foreground">Store {merchant.storeId}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void signOut()}>
          Sign out
        </Button>
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-[18rem_1fr]">
        <aside className="flex min-h-0 flex-col gap-3 border-r p-4">
          <Button
            onClick={() => {
              select(null);
              setNewForApp(null);
            }}
          >
            New app
          </Button>
          <h2 className="text-sm font-medium">Your apps</h2>
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
            {apps.length === 0 && <p className="text-sm text-muted-foreground">No apps yet. Describe one to start.</p>}
            {apps.map((a) => {
              const l = taskLabel(a.latest);
              const selected = a.tasks.some((t) => t.taskId === current);
              return (
                <button
                  key={a.appId}
                  type="button"
                  onClick={() => {
                    setNewForApp(null);
                    select(a.latest.taskId);
                  }}
                  className={`w-full rounded-lg border p-3 text-left transition hover:bg-muted ${selected ? "bg-muted" : ""}`}
                >
                  <div className="line-clamp-2 text-sm font-medium">{a.title}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {!(a.latest.state === "TASK_STATE_COMPLETED" && a.liveVersion) && <Badge variant={l.variant}>{l.text}</Badge>}
                    {a.liveVersion && <Badge variant="secondary">Live v{a.liveVersion}</Badge>}
                  </div>
                </button>
              );
            })}
          </div>
        </aside>

        <main className="flex min-h-0 flex-col">
          {current && (
            <div className="flex flex-wrap items-center gap-2 border-b px-6 py-3">
              <h2 className="mr-2 line-clamp-1 font-medium">{currentApp?.title ?? "Your app"}</h2>
              {label && <Badge variant={label.variant}>{label.text}</Badge>}
              {currentApp?.liveVersion && <Badge variant="secondary">Live v{currentApp.liveVersion}</Badge>}
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  className={`inline-block size-2 rounded-full ${conn === "live" ? "bg-green-600" : conn === "error" ? "bg-destructive" : conn === "ended" ? "bg-muted-foreground" : "animate-pulse bg-amber-500"}`}
                />
                {conn === "live" ? "Live updates" : conn === "ended" ? "Finished" : conn === "error" ? "Updates stopped" : conn === "reconnecting" ? "Reconnecting" : "Connecting"}
              </span>
              <div className="ml-auto flex gap-2">
                {currentApp && currentApp.tasks.length > 1 && (
                  <select
                    className="h-7 rounded-md border bg-background px-2 text-xs"
                    value={current}
                    onChange={(e) => select(e.target.value)}
                  >
                    {currentApp.tasks.map((t, i) => (
                      <option key={t.taskId} value={t.taskId}>
                        {i === 0 ? "Latest" : `Earlier ${i}`}: {taskLabel(t).text}
                      </option>
                    ))}
                  </select>
                )}
                {(conn === "error" || conn === "ended") && !terminal && (
                  <Button size="sm" variant="outline" onClick={() => setNonce((n) => n + 1)}>
                    Reconnect
                  </Button>
                )}
                {!terminal && state && (
                  <Button size="sm" variant="destructive" disabled={busy} onClick={() => void cancel()}>
                    Stop
                  </Button>
                )}
                {terminal && appId && (
                  <Button size="sm" variant="outline" onClick={() => setNewForApp(appId)}>
                    Request a change
                  </Button>
                )}
              </div>
            </div>
          )}

          {current && latestTrace && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b bg-muted/40 px-6 py-2 text-xs text-muted-foreground">
              <span>Workspace {latestTrace.sandbox ? latestTrace.sandbox.slice(0, 12) : "starting"}</span>
              <span>
                {trace?.length} step{trace?.length === 1 ? "" : "s"} done
              </span>
              <span>
                last: {latestTrace.phase}, {latestTrace.outcome}
                {latestTrace.failure ? ` (${latestTrace.failure})` : ""} in {elapsed(latestTrace.durationMs)}
              </span>
              <span>{latestTrace.tools} actions</span>
              <span>AI spend ${(trace ?? []).reduce((a, t) => a + (t.costUsd ?? 0), 0).toFixed(2)}</span>
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
            <div className="mx-auto max-w-3xl space-y-3">
              {!current && (
                <div className="py-10 text-center">
                  <h2 className="text-xl font-semibold">What should we build?</h2>
                  <p className="mx-auto max-w-lg text-sm text-muted-foreground">
                    Describe the app in your own words. We ask a few questions, show you a plan to approve, build and test it on your store, then ask
                    before anything goes live.
                  </p>
                </div>
              )}
              {thread.map((it) =>
                it.turn ? (
                  <div key={it.key} className="flex justify-end">
                    <div className="max-w-[80%] rounded-2xl bg-primary px-3 py-2 text-sm whitespace-pre-wrap text-primary-foreground">{it.turn.text}</div>
                  </div>
                ) : it.entry ? (
                  <OutputView key={it.key} o={it.entry.output} open={it.entry.seq === openSeq} terminal={terminal} act={act} />
                ) : null,
              )}
              {current && working && <StepList steps={steps} now={now} since={workingSince} lastEventAt={lastEventAt} />}
              {latestTrace && working && latestTrace.events.length > 0 && (
                <details className="rounded-lg border p-2 text-xs text-muted-foreground">
                  <summary className="cursor-pointer">Details of the last step</summary>
                  <ul className="mt-1 space-y-0.5 font-mono">
                    {latestTrace.events.map((e, i) => (
                      <li key={i}>
                        +{elapsed(e.ms)} {e.kind} {e.detail ?? ""}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <div ref={bottom} />
            </div>
          </div>

          {error && <div className="border-t bg-destructive/10 px-6 py-2 text-sm text-destructive">{error}</div>}

          {composing ? (
            <div className="border-t px-6 py-3">
              <div className="mx-auto flex max-w-3xl gap-2">
                <Textarea
                  rows={2}
                  value={text}
                  maxLength={4000}
                  placeholder={newForApp ? "What should change in this app?" : "Show a free shipping progress bar in the cart"}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (!(e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing)) return;
                    e.preventDefault();
                    if (text.trim() && !busy) void start(text.trim(), newForApp);
                  }}
                />
                <div className="flex flex-col gap-1">
                  <Button disabled={busy || !text.trim()} onClick={() => void start(text.trim(), newForApp)}>
                    {newForApp ? "Send" : "Build it"}
                  </Button>
                  {newForApp && (
                    <Button variant="ghost" size="sm" onClick={() => setNewForApp(null)}>
                      Back
                    </Button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="border-t px-6 py-3">
              <div className="mx-auto max-w-3xl space-y-1">
                <div className="flex gap-2">
                  <Textarea
                    rows={2}
                    value={text}
                    maxLength={4000}
                    disabled={!canSay}
                    placeholder={sayHint}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if (!(e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing)) return;
                      e.preventDefault();
                      if (text.trim() && canSay && !busy) say(text.trim());
                    }}
                  />
                  <Button disabled={busy || !canSay || !text.trim()} onClick={() => say(text.trim())}>
                    Send
                  </Button>
                </div>
                <div className="text-xs text-muted-foreground">{sayNote}</div>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
