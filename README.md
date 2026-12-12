# ig-daily — roz 9 AM Instagram post, phone ke bina

GitHub Actions daily 09:00 IST (03:30 UTC) pe chalta hai:
image generate → catbox pe host → IG container → publish → `data/state.json` update.

Phone band ho, AntiGem off ho — kuch farq nahi padta. Sirf GitHub aur Meta ka
token chahiye.

## Kya kahan hai

| File | Kaam |
|---|---|
| `scripts/post.mjs` | Poora pipeline (zero deps) |
| `data/prompts.json` | 20 ready prompt + caption pairs (rotate daily) |
| `data/queue.json` | Apne images ka queue (optional, priority) |
| `data/hashtags.txt` | Fixed hashtag block |
| `data/state.json` | Kya post ho chuka (duplicate rokta hai) |
| `.github/workflows/daily.yml` | Cron + manual run |

## Setup (one time)

1. Repo ke **Settings → Secrets and variables → Actions** me do secrets:
   - `IG_ACCESS_TOKEN` — Meta long-lived token
   - `IG_USER_ID` — `17841474128537094` (@movie_loverr_143)
2. Actions tab → `daily-ig-post` → **Run workflow** se pehla test.
   - Pehle `skip_ig = true` (sirf image + hosting test)
   - Phir `no_publish = true` (container banega, publish nahi)
   - Phir normal run (live post)
3. Done. Roz 03:30 UTC pe khud chalega.

## Token

Long-lived token ~60 din chalta hai. Expire hone par run fail hoga aur GitHub
email bhej dega. Naya token:
- Graph API Explorer se short-lived token → `oauth/access_token?grant_type=fb_exchange_token`
  se long-lived banao, ya Meta app dashboard se dobara generate karo.
- Secret update karo, bas.

Agar Meta "API access blocked (200/5258005)" de raha ho to token nahi, **app**
block/restrict hua hai — naya Meta app banana padega.

## Image hosting

IG ko public direct image URL chahiye. Script ye order try karta hai:

1. **ImgBB** — agar `IMGBB_API_KEY` secret set ho (sabse reliable).
2. **GitHub raw** — repo public hai, `images/` me commit karke raw URL use hota hai (default, bina extra account).
3. **catbox** — datacenter IPs block karta hai, isliye Actions me fail hota hai. Sirf local fallback.

Agar IG raw.githubusercontent.com ka URL reject kare, to ImgBB key add karo (imgbb.com → API).

## Queue me apne images daalna

`data/queue.json`:
```json
{
  "items": [
    {
      "id": "2026-12-15-dune",
      "title": "Dune",
      "image": "assets/queue/dune.jpg",
      "caption": "Fear is the mind-killer."
    }
  ]
}
```
Queue khatam hone par automatic `prompts.json` se generate hota hai
(Pollinations, free).

## Local test

```bash
SKIP_IG=1 npm run post           # image + upload only
NO_PUBLISH=1 npm run post        # container banao, publish nahi
npm run post                     # live post
```

`.env` me local secrets rakh sakte ho (gitignored).

## Cron ki honest baat

- GitHub scheduled runs 5–20 min late ho sakte hain (9:05–9:20 IST normal hai).
- Private repo rakho — public repo me 60 din inactivity pe schedule disable ho jata hai.
- Free plan: 2000 min/month; ye job ~1–2 min, mahine ka ~60 min.
