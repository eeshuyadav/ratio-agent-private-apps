import { session, signIn, signOut } from "../../../../lib/builder/handlers.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (req: Request) => session(req);
export const POST = (req: Request) => signIn(req);
export const DELETE = (req: Request) => signOut(req);
