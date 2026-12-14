"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";

type Project = {
  id: string;
  name: string;
  slug: string;
  merchant_id: string | null;
  sandbox_state: string;
  activity: string;
  last_error: string | null;
  bundle_version: number;
  spent_usd: number;
  app_registered: number;
  preview_url: string;
  admin_url: string;
  api_url: string;
  callback_url: string | null;
  webhook_url: string | null;
  storefront_script_url: string;
  releases: Release[];
};
type Release = { n: number; target: string; bundle_version: number; zip_bytes: number; status: string; created_at: number };
type Message = { role: string; content: string; created_at: number };
type Event = { kind: string; detail: string | null; ms: number | null; created_at: number };
type Detail = { project: Project; messages: Message[]; events: Event[] };

const CP = "/cp";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${CP}${path}`, { headers: { "content-type": "application/json" }, ...init });
  return r.json() as Promise<T>;
}

const busy = (a: string) => a !== "idle" && a !== "error";

const STEP_LABELS: Record<string, string> = {
  "create-sandbox": "Starting your sandbox",
  connect: "Connecting to your sandbox",
  resume: "Waking up your sandbox",
  "restart-services": "Starting your app",
  "install-node": "Preparing tools",
  "dev-db": "Preparing your database",
  "restore-code": "Restoring your code",
  "create-from-starter": "Creating your app",
  "install-deps": "Installing dependencies",
  "save-bundle": "Saving your work",
  migrate: "Updating the database",
  build: "Building your app",
  "start-backend": "Starting your app",
  "install-agent": "Preparing the builder",
  "agent-turn": "The builder is working on your request",
  "rebuild-and-restart": "Rebuilding your app with the changes",
  "build-admin-zip": "Building the admin for your sandbox store",
  pause: "Pausing",
  "delete-sandbox": "Removing the sandbox",
};

function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith("**") && part.endsWith("**") ? (
          <strong key={i}>{part.slice(2, -2)}</strong>
        ) : part.startsWith("`") && part.endsWith("`") ? (
          <code key={i} className="rounded bg-muted px-1 py-0.5 text-xs">{part.slice(1, -1)}</code>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

function Rich({ text }: { text: string }) {
  return (
    <div className="space-y-1 text-sm">
      {text.split("\n").map((line, i) => {
        const bullet = /^\s*[-*]\s+/.exec(line);
        if (bullet) {
          return (
            <div key={i} className="flex gap-2 pl-2">
              <span>&bull;</span>
              <span>
                <Inline text={line.slice(bullet[0].length)} />
              </span>
            </div>
          );
        }
        return line.trim() ? (
          <p key={i}>
            <Inline text={line} />
          </p>
        ) : (
          <div key={i} className="h-1" />
        );
      })}
    </div>
  );
}

export default function Home() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [form, setForm] = useState({ name: "", slug: "", merchantId: "" });
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setProjects(await call<Project[]>("/api/projects"));
      if (current) setDetail(await call<Detail>(`/api/projects/${current}`));
      setError(null);
    } catch {
      setError("Cannot reach the control plane on port 3000.");
    }
  }, [current]);

  useEffect(() => {
    const first = setTimeout(() => void refresh(), 0);
    const t = setInterval(() => void refresh(), 3000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [refresh]);

  async function create() {
    const p = await call<Project & { error?: string }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: form.name, slug: form.slug, merchantId: form.merchantId.trim() }),
    });
    if (p.error) return setError(p.error);
    setForm({ name: "", slug: "", merchantId: "" });
    setCurrent(p.id);
  }

  async function send() {
    if (!current || !text.trim()) return;
    await call(`/api/projects/${current}/messages`, { method: "POST", body: JSON.stringify({ text }) });
    setText("");
    void refresh();
  }

  async function act(path: string, method = "POST") {
    if (!current) return;
    await call(`/api/projects/${current}/${path}`, { method });
    void refresh();
  }

  const p = detail?.project;

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex items-center justify-between border-b px-6 py-4">
        <div>
          <h1 className="text-lg font-semibold">Ratio App Builder</h1>
          <p className="text-sm text-muted-foreground">Describe the app you want. We build it, run it and keep your progress.</p>
        </div>
        {error && <span className="text-sm text-destructive">{error}</span>}
      </header>

      <div className="grid flex-1 grid-cols-1 md:grid-cols-[320px_1fr]">
        <aside className="space-y-6 border-r p-4">
          <Card>
            <CardHeader>
              <CardTitle>New app</CardTitle>
              <CardDescription>Name it and pick a short id.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="name">App name</Label>
                <Input id="name" value={form.name} placeholder="Announcement Bar" onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="slug">Short id</Label>
                <Input id="slug" value={form.slug} placeholder="announce" onChange={(e) => setForm({ ...form, slug: e.target.value.toLowerCase() })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="mid">Sandbox store mid</Label>
                <Input id="mid" value={form.merchantId} placeholder="19v4an5c5p45" onChange={(e) => setForm({ ...form, merchantId: e.target.value })} />
                <p className="text-xs text-muted-foreground">The app is built and tested on this store before it goes live.</p>
              </div>
              <Button className="w-full" onClick={() => void create()} disabled={!form.name || !form.slug || !form.merchantId.trim()}>
                Create app
              </Button>
            </CardContent>
          </Card>

          <div className="space-y-2">
            <h2 className="text-sm font-medium">Your apps</h2>
            {projects.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
            {projects.map((x) => (
              <button
                key={x.id}
                type="button"
                onClick={() => setCurrent(x.id)}
                className={`w-full rounded-lg border p-3 text-left transition hover:bg-muted ${x.id === current ? "bg-muted" : ""}`}
              >
                <div className="font-medium">{x.name}</div>
                <div className="mt-1 flex gap-2">
                  <Badge variant="outline">{x.sandbox_state}</Badge>
                  <Badge variant={x.activity === "error" ? "destructive" : "secondary"}>{x.activity}</Badge>
                </div>
              </button>
            ))}
          </div>
        </aside>

        <main className="space-y-4 p-6">
          {!p ? (
            <p className="text-muted-foreground">Pick or create an app.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="mr-2 text-xl font-semibold">{p.name}</h2>
                <Badge variant="outline">sandbox: {p.sandbox_state}</Badge>
                <Badge variant={p.activity === "error" ? "destructive" : "secondary"}>{p.activity}</Badge>
                <Badge variant="outline">saved version {p.bundle_version}</Badge>
                <Badge variant="outline">${p.spent_usd.toFixed(2)} AI spend</Badge>
                <Badge variant="outline">{p.app_registered ? "registered in portal" : "not registered in portal"}</Badge>
              </div>
              {p.last_error && <p className="text-sm text-destructive">{p.last_error}</p>}
              <div className="flex flex-wrap gap-2">
                <a href={p.admin_url} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center rounded-lg border px-2.5 text-sm hover:bg-muted">
                  Open app preview
                </a>
                <a href={`${p.preview_url}ready`} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center rounded-lg border px-2.5 text-sm text-muted-foreground hover:bg-muted">
                  Backend health
                </a>
                <Button variant="outline" onClick={() => void act("start")} disabled={busy(p.activity)}>Start or resume</Button>
                <Button variant="outline" onClick={() => void act("pause")} disabled={busy(p.activity) || p.sandbox_state !== "running"}>Pause</Button>
                <Button variant="destructive" onClick={() => void act("sandbox", "DELETE")} disabled={busy(p.activity)}>Delete sandbox</Button>
              </div>

              <Card>
                <CardHeader>
                  <CardTitle>Sandbox store</CardTitle>
                  <CardDescription>
                    Try your app on store {p.merchant_id ?? "not set"} before it goes live. Each update makes a new admin version for the
                    sandbox developer portal.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <Button
                    disabled={busy(p.activity)}
                    onClick={() => void call(`/api/projects/${p.id}/releases`, { method: "POST" }).then(() => refresh())}
                  >
                    Update sandbox store
                  </Button>
                  {p.releases.length > 0 && (
                    <Table>
                      <TableBody>
                        {p.releases.map((r) => (
                          <TableRow key={r.n}>
                            <TableCell className="w-24">Release {r.n}</TableCell>
                            <TableCell className="text-muted-foreground">{new Date(r.created_at).toLocaleString()}</TableCell>
                            <TableCell>{r.status === "awaiting-upload" ? "Waiting for portal upload" : r.status}</TableCell>
                            <TableCell className="text-right">
                              <a className="text-sm underline" href={`${CP}/api/projects/${p.id}/releases/${r.n}/admin.zip`}>
                                Admin zip ({Math.round(r.zip_bytes / 1024)} KB)
                              </a>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Addresses</CardTitle>
                  <CardDescription>Use these in the developer portal and on the store.</CardDescription>
                </CardHeader>
                <CardContent>
                  <Table>
                    <TableBody>
                      {[
                        ["Admin", p.admin_url.split("?")[0]],
                        ["API", p.api_url],
                        ["Install callback", p.callback_url ?? "needs a public address"],
                        ["Webhook", p.webhook_url ?? "needs a public address"],
                        ["Storefront script", p.storefront_script_url],
                      ].map(([label, value]) => (
                        <TableRow key={label}>
                          <TableCell className="w-40 text-muted-foreground">{label}</TableCell>
                          <TableCell className="font-mono text-xs break-all whitespace-normal">{value}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Chat</CardTitle>
                  <CardDescription>Tell the builder what to change. Your work is saved after every reply.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <ScrollArea className="h-80 rounded-lg border p-3">
                    {detail.messages.length === 0 && <p className="text-sm text-muted-foreground">Describe the app you want.</p>}
                    {detail.messages.map((m, i) => (
                      <div key={`${m.created_at}-${i}`} className="mb-3">
                        <div className="text-xs text-muted-foreground">{m.role === "agent" ? "builder" : m.role}</div>
                        {m.role === "merchant" ? <p className="whitespace-pre-wrap text-sm">{m.content}</p> : <Rich text={m.content} />}
                      </div>
                    ))}
                    {busy(p.activity) && (
                      <div className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
                        <span className="inline-block size-2 animate-pulse rounded-full bg-primary" />
                        {STEP_LABELS[p.activity] ?? "Working"}...
                      </div>
                    )}
                  </ScrollArea>
                  <div className="flex gap-2">
                    <Textarea value={text} rows={2} placeholder="Show a message bar at the top of every page" onChange={(e) => setText(e.target.value)} />
                    <Button onClick={() => void send()} disabled={!text.trim() || busy(p.activity)}>Send</Button>
                  </div>
                </CardContent>
              </Card>

              <Separator />
              <div>
                <h3 className="mb-2 text-sm font-medium">Activity</h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Time</TableHead>
                      <TableHead>Step</TableHead>
                      <TableHead>Took</TableHead>
                      <TableHead>Result</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {detail.events.map((e, i) => {
                      const d = e.detail ? (JSON.parse(e.detail) as unknown) : "";
                      return (
                        <TableRow key={`${e.created_at}-${i}`}>
                          <TableCell className="text-muted-foreground">{new Date(e.created_at).toLocaleTimeString()}</TableCell>
                          <TableCell>{e.kind}</TableCell>
                          <TableCell>{e.ms != null ? `${(e.ms / 1000).toFixed(1)}s` : ""}</TableCell>
                          <TableCell className={d === "ok" ? "text-green-700" : "text-muted-foreground"}>{String(d)}</TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
