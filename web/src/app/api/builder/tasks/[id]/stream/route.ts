import { subscribe } from "../../../../../../lib/builder/handlers.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = async (req: Request, ctx: Ctx) => subscribe(req, (await ctx.params).id);
