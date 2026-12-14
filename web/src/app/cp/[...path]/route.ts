import type { NextRequest } from "next/server";

const base = process.env.CONTROL_PLANE_URL ?? "http://localhost:3000";

async function forward(req: NextRequest, params: Promise<{ path: string[] }>) {
  const { path } = await params;
  if (path[0] !== "api") return Response.json({ error: "not found" }, { status: 404 });
  const target = `${base}/${path.map(encodeURIComponent).join("/")}${req.nextUrl.search}`;
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
  const res = await fetch(target, {
    method: req.method,
    headers: {
      "content-type": req.headers.get("content-type") ?? "application/json",
      "x-cp-admin-token": process.env.CP_ADMIN_TOKEN ?? "",
    },
    body,
    cache: "no-store",
  });
  const headers = new Headers({ "content-type": res.headers.get("content-type") ?? "application/json" });
  const disposition = res.headers.get("content-disposition");
  if (disposition) headers.set("content-disposition", disposition);
  return new Response(await res.arrayBuffer(), { status: res.status, headers });
}

type Ctx = { params: Promise<{ path: string[] }> };

export const GET = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
export const POST = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
export const DELETE = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
