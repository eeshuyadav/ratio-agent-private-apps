import { cancel, getTask } from "../../../../../lib/builder/handlers.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = async (req: Request, ctx: Ctx) => getTask(req, (await ctx.params).id);
export const DELETE = async (req: Request, ctx: Ctx) => cancel(req, (await ctx.params).id);
