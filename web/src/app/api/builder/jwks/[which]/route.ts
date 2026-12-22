import { jwks } from "../../../../../lib/builder/handlers.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ which: string }> };

export const GET = async (_req: Request, ctx: Ctx) => jwks((await ctx.params).which);
