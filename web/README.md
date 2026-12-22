This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

## Builder chat (`/builder`)

The merchant-facing page where a store describes an app, answers questions, approves the plan, watches the build and approves publishing. The browser talks only to the route handlers under `src/app/api/builder/`; they hold the keys and call the A2A server (`a2a/`) as its client, the same way Arya does.

- **Merchant identity**: `getMerchant(req)` in `src/lib/builder/session.ts` reads an HttpOnly, HMAC-signed `builder_session` cookie. The sign-in stub sets it from a store id (default `19v4an5c5p45`). Swap this one function for Ratio OAuth or an app-store session token later.
- **Keys**: on first use, `data/builder-keys.json` (mode 600, gitignored) gets an Ed25519 key for per-call service JWTs, one for approval signatures, and the session secret. Public JWKS: `GET /api/builder/jwks/service` and `/api/builder/jwks/approval`, also written to `data/builder-*.jwks.json` by the dev script.
- **Approvals**: the browser sends `{taskId, cardId, hash, decision}` from a tap. The server reads the task, checks the hash against the latest open card it saw, and signs `ratio-builder-approval/v1` with the session's store id. Typed text never becomes an approval.
- **Streams**: `GET /api/builder/tasks/<id>/stream` relays `SubscribeToTask` as SSE and honours `Last-Event-ID`; the page reconnects with the last seq, so builds longer than the 15 minute stream lifetime keep updating.

### Run

```sh
npm run builder:dev                       # fake backend, no cost
BUILDER_BACKEND=sdk npm run builder:dev   # real builder: E2B sandbox per app, Claude agent
```

Open http://localhost:3001/builder. The script starts the A2A server on :8787 (trusting the dashboard JWKS and approval key, `A2A_AUTH_MODES=service_jwt`) and the web app on :3001.

For `sdk` it also reads `.env` and `data/builder-live.env` from the repo root (or the main checkout when run from a worktree, or `BUILDER_ENV_DIR`), and needs `E2B_API_KEY`, `BUILDER_TOKEN_SECRET` and `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`. It starts the control plane on `PORT` if it is not already up (an already running one must have the same `BUILDER_TOKEN_SECRET`), opens a cloudflared quick tunnel to it for `BUILDER_LLM_BASE_URL=<tunnel>/llm` unless that is set, and a second quick tunnel to the callback server (:8790) for `BUILDER_PUBLIC_URL` unless that is set. Template `BUILDER_TEMPLATE` defaults to `ratio-private-app`, memory to `BUILDER_MEMORY_STORE=local`. A random `BUILDER_ADMIN_TOKEN` lets the page read finished turn traces (sandbox id, tool calls, spend).

### Test

```sh
npm test            # route handlers and an end to end fake flow against a real A2A server
npm run typecheck
```
