# What's It — big AI (Haiku route)

Route: photo shrunk on the phone (~768px, location/EXIF stripped) →
this Cloudflare Worker proxy → Anthropic Claude Haiku vision → answer.
The API key lives only as a Worker secret. Anthropic does not train on API
photos and deletes them within 30 days. We store nothing.

Cost (Dec 13, 2026 research): ~$0.19 per 1,000 photos, proxy $0/mo free
tier, under $5/month all-in at launch traffic. Hard caps in the worker:
60 photos/day per connection, 2,000/day total. Anthropic $10/mo spend
limit is the final backstop.

## Chris's one tap (accounts + card + key — nobody else can do this)

1. **Anthropic:** https://console.anthropic.com — create account, add card,
   set monthly spend limit **$10**, create an API key. Copy the key once.
2. **Cloudflare:** https://dash.cloudflare.com/sign-up — free account.
3. Paste the key **only** where Muse tells you (Worker secret /
   Secure Vault). Never in chat, never in GitHub, never in the app.

## Deploy (Muse does this after the tap)

```sh
cd worker
npx wrangler login
npx wrangler kv namespace create RATE_KV   # paste id into wrangler.toml
npx wrangler secret put ANTHROPIC_API_KEY  # paste key at the prompt
npx wrangler deploy                        # prints the proxy URL
```

Then set `BIG_AI_URL` in `../index.html` to the printed
`https://whats-it-big-ai.<account>.workers.dev` URL, push, verify live,
test heater / lighter / cat. Until then the app runs on-phone only and
says so.
