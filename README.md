# Kingsley AI Studio

A browser-based creative studio with AI Story Writer, AI Video Generator, and AI Voice Studio.

## Current implementation

- Static frontend: `public/index.html`
- Isolated preview page: `public/preview/index.html`
- Netlify Functions: `netlify/functions/`
- Automated backend and frontend checks: `tests/backend.test.mjs`
- Netlify response security headers: `public/_headers`

The preview page uses separate browser-storage keys. It is not the production page.

## Required Netlify environment variables

Set these in the Netlify site's environment-variable settings. Never commit real secret values.

| Variable | Required for | Notes |
| --- | --- | --- |
| `SUPABASE_URL` | Story, Video, Audio functions | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Story, Video, Audio functions | Secret server-side key; never expose in frontend |
| `STORY_CREDIT_COST` | Story function | Positive whole-number credit debit per story |
| `GEMINI_API_KEY` | Story function | Google Gemini API key |
| `AGNES_API_KEY` | Video function | Agnes API key |
| `AGNES_BASE_URL` | Video function | Optional; defaults to `https://apihub.agnes-ai.com` |
| `VIDEO_DAILY_LIMIT` | Video function | Optional; default 3 successful/reserved video jobs per account per UTC day |
| `AUDIO_DAILY_LIMIT` | Audio function | Optional; default 10 successful/reserved narration requests per account per UTC day |

The Supabase URL and publishable key used by the browser are currently configured in the HTML. The publishable key is intended for browser use; the service-role key is not.

## Supabase requirements that must be verified before launch

1. Confirm the `ks_process_credits` RPC exists and accepts the parameters used by the Story function: `p_user_id`, `p_amount`, `p_type`, `p_reference_id`, and `p_description`.
2. Confirm the RPC returns JSON with `success: true` only after a successful debit or refund.
3. Verify transaction safety, duplicate-reference handling, insufficient-credit handling, and atomic balance updates.
4. Verify how new accounts receive credits and how balances are displayed.
5. Verify RLS policies and ownership for `story_projects`.
6. Apply `supabase/migrations/202612160001_media_usage_quotas.sql` to the correct Supabase project. Video and Audio functions fail closed until the `ks_media_usage_action` RPC is installed. Default daily caps are 3 video jobs and 10 audio narrations per account per UTC day; configure `VIDEO_DAILY_LIMIT` and `AUDIO_DAILY_LIMIT` if needed.
7. Verify Supabase Auth email confirmation, password recovery, redirect URLs, and allowed site URLs.

Do not enable public launch until these checks are completed against the actual Supabase project.

## Provider and usage notes

- Story requests debit `STORY_CREDIT_COST` credits through Supabase before calling Gemini. A failed generation attempts a refund.
- Video generation uses the configured Agnes account. A signed, user-bound job token is required to poll a video job. New video jobs reserve and consume a durable per-user daily quota.
- Audio generation uses the Abena TTS endpoint. The backend validates the user's Supabase session and reserves usage against the durable Supabase daily quota before provider requests.
- Provider calls are not covered by the automated mocked tests. Live calls may consume provider credits or incur charges and require explicit approval.
- Paid plans, checkout, and recurring subscriptions are not implemented. Plan labels in the interface are preferences only, not enforced entitlements.
- Projects are saved in the current browser. Story cloud saving uses the existing `story_projects` table if its schema and RLS permit it. Video/audio files are not uploaded to cloud storage.

## Run automated checks

Use Node.js 24:

```sh
node --check netlify/functions/generate-story.mjs
node --check netlify/functions/generate-video.mjs
node --check netlify/functions/generate-audio.mjs
node --test tests/backend.test.mjs
```

The GitHub Actions workflow runs these checks on pushes and pull requests.

## Launch checklist

- [ ] Verify Supabase schema, RPC behavior, RLS, auth settings, and initial credit allocation.
- [ ] Apply the media-usage SQL migration to the actual Supabase project and verify the RPC permissions and atomic quota behavior.
- [ ] Complete the draft Privacy Policy and Terms pages with the real operator identity, contact route, governing law, age requirements, and verified provider/data-retention practices.
- [ ] Confirm Gemini, Agnes, and Abena credentials and account permissions.
- [ ] Run approved live integration tests with a known test account and explicit provider-cost approval.
- [ ] Configure all Netlify environment variables on the new site.
- [ ] Deploy a preview and test signup, login, story debit/refund, video generation/status polling, and audio generation.
- [ ] Verify production headers, custom domain/HTTPS, and account recovery redirects.
- [ ] Obtain explicit approval before merging or publishing the production site.

## Safety

Never commit API keys, Supabase service-role credentials, passwords, or provider tokens. Do not expose the Supabase service-role key in browser code. Keep the preview and production branches separate until the release is approved.
