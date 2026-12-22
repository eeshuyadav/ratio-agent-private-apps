import { trace } from "../../../../../lib/builder/handlers.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ appId: string }> };

export const GET = async (req: Request, ctx: Ctx) => trace(req, (await ctx.params).appId);
