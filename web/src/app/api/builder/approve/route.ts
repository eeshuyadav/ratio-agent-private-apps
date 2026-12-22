import { approve } from "../../../../lib/builder/handlers.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (req: Request) => approve(req);
