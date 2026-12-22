import { listApps, send } from "../../../../lib/builder/handlers.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (req: Request) => listApps(req);
export const POST = (req: Request) => send(req);
