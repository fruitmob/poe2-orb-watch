# Orb Watch

Tracks the Divine Orb and Exalted Orb list prices on timesaver.gg's Path of Exile 2 page and says whether the price is still dropping or has leveled off.

- `scrape.mjs` reads the two prices and appends a point to `data/history.json`.
- `local-run.mjs` runs that check and pushes the new point here. A scheduled task on one PC calls it every hour, so the history has gaps whenever that PC is off.
- `index.html` charts the history and makes the call. `signals.mjs` holds the logic both share.
- `config.json` holds shared settings:
  - `targets.divine` is a price per orb, `targets.exalted` a price per 100. When the store price reaches one, the page flags it and Discord gets a message.
  - `pageUrl` is appended to Discord messages.
  - `dropAlertPct` is the 24-hour drop that triggers a Discord message (0.10 = 10%).
  - `note` is a line of context shown at the bottom of the page.

## The hourly task

A Windows scheduled task named `Orb Watch price check` runs `node local-run.mjs` at 17 minutes past each hour while the PC is on and signed in. Each run adds a line to `local-run.log` (not committed). The push uses the gh CLI's sign-in for the repo owner, read at run time.

```
schtasks /Query /TN "Orb Watch price check"            # is it there, when did it last run
schtasks /Run /TN "Orb Watch price check"              # run it now
schtasks /Delete /TN "Orb Watch price check" /F        # remove it
```

## Discord alerts

Optional. Create a webhook in a Discord channel (Channel settings → Integrations → Webhooks), then put it in a file named `.env` next to `local-run.mjs` as one line: `DISCORD_WEBHOOK_URL=...`. That file is ignored by git. Without it the tracker still records prices; it just doesn't post.

Messages go out when a price reaches a target in `config.json`, drops 10% or more in 24 hours (once a day at most), or levels off after falling.

## Run it by hand

```
node scrape.mjs --dry-run   # print the current prices, write nothing
node scrape.mjs             # record a point
node local-run.mjs          # record a point and push it
```

Needs Node 18 or newer. No dependencies.
