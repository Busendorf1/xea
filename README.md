# Paayh (Xea) Web Platform

Next.js App Router web platform for targeted advertising, audience attention monetization, creator highlights, and advertiser analytics.

## Tech Stack

- **Framework**: Next.js 15 (App Router, TypeScript)
- **Database & Edge Functions**: Supabase (PostgreSQL, Row-Level Security, Deno Edge Functions)
- **Caching & Rate Limiting**: Upstash / Redis
- **Authentication**: Auth0 (`@auth0/nextjs-auth0`)
- **Testing**: Vitest (`npm test`)

## Getting Started

1. Install dependencies:

   ```bash
   npm install
   ```

2. Configure environment variables in `.env.local` using placeholder values for your environment (never commit real secrets or service role keys):

   ```env
   AUTH0_DOMAIN=your-tenant.auth0.com
   AUTH0_CLIENT_ID=your_auth0_client_id
   AUTH0_CLIENT_SECRET=your_auth0_client_secret
   AUTH0_SECRET=your_random_session_secret
   APP_BASE_URL=http://localhost:3000

   NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=your_supabase_anon_key
   SUPABASE_SERVICE_ROLE_KEY=your_supabase_service_role_key

   UPSTASH_REDIS_REST_URL=https://your-redis.upstash.io
   UPSTASH_REDIS_REST_TOKEN=your_upstash_token

   EARN_TOKEN_SECRET=your_hmac_signing_secret
   PII_ENCRYPTION_KEY=your_32_byte_base64_or_hex_key
   ```

3. Run the development server:

   ```bash
   npm run dev
   ```

## Verification Scripts

```bash
npm run typecheck
npm run lint
npm test
```

## Security Practices

- Keep all service-role keys, HMAC secrets, payment webhook secrets, and encryption keys out of version control and `NEXT_PUBLIC_*` client bundles.
- Protected tables use strict Row-Level Security (`service_role` / server-verified ownership); client requests go through authenticated API routes or verified Edge Functions.
- Never run `git push` or deploy scripts without explicit review and passing local checks.
