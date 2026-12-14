# Orb Watch

Tracks the Divine Orb and Exalted Orb list prices on timesaver.gg's Path of Exile 2 page and says whether the price is still dropping or has leveled off.

- `scrape.mjs` reads the two prices and appends a point to `data/history.json`.
- `local-run.mjs` runs that check and pushes the new point here. A scheduled task on one PC calls it every hour, so the history has gaps whenever that PC is off.
- `index.html` charts the history and makes the call. `signals.mjs` holds the logic both share.
- `scan.mjs` reads poe.ninja's Currency Exchange figures for the busiest items and writes `data/scan.json`. `scanner.html` turns that into buy and sell calls. `exchange.mjs` holds the logic both share. See "The exchange scanner" below.
- `config.json` holds shared settings:
  - `targets.divine` is a price per orb, `targets.exalted` a price per 100. When the store price reaches one, the page flags it and Discord gets a message.
  - `pageUrl` is appended to Discord messages.
  - `dropAlertPct` is the 24-hour drop that triggers a Discord message (0.10 = 10%).
  - `note` is a line of context shown at the bottom of the page.

## The exchange scanner

The in-game Currency Exchange trades each item against Divines, Chaos and Exalted in three separate order books, and the three often disagree. The scanner looks for items that are cheap in one book and dear in another: buy with one currency, post the item for sale in the other.

- **Buy** means the gap is 20% or more today, was 12% or more yesterday, both sides traded at least 100 Divines' worth, and the item's own price has not dropped 10% or jumped 40% in a day.
- **Small test** means there is a gap but one of those is missing.
- **Running hot** and **Falling** mean the item's price is moving more than the gap is worth.
- "What I'm holding" is saved in the browser, not in this repo. It says when a position is worth listing and when to get out.

The prices are poe.ninja's average for each order book for the day, so they lag the game. The page says to trust the exchange over the page.

`config.json` → `scanner` holds the thresholds: `minGap`, `strongGap`, `minPairVolume` (Divines' worth per side per day), `minVolume` and `maxItems` (which items get read). `scan.mjs` asks poe.ninja for 14 category lists and then one request per item, 200 ms apart, and skips items whose list figures have not changed since the last scan.

```
node scan.mjs --dry-run   # print the calls, write nothing
node scan.mjs             # write data/scan.json
```

## The hourly task

A Windows scheduled task named `Orb Watch price check` runs `node local-run.mjs` at 17 minutes past each hour while the PC is on and signed in. It records the store prices, runs the exchange scan, and pushes both. Each run adds a line to `local-run.log` (not committed). The push uses the gh CLI's sign-in for the repo owner, read at run time.

```
schtasks /Query /TN "Orb Watch price check"            # is it there, when did it last run
schtasks /Run /TN "Orb Watch price check"              # run it now
schtasks /Delete /TN "Orb Watch price check" /F        # remove it
```

## Discord alerts

Optional. Create a webhook in a Discord channel (Channel settings → Integrations → Webhooks), then put it in a file named `.env` next to `local-run.mjs` as one line: `DISCORD_WEBHOOK_URL=...`. That file is ignored by git. Without it the tracker still records prices; it just doesn't post.

Messages go out when a price reaches a target in `config.json`, drops 10% or more in 24 hours (once a day at most), or levels off after falling.

The exchange scanner posts to the same webhook when an item becomes a **Buy**: its name, the expected gain, what to buy with, and the order to post. The first scan after the webhook is added lists the current buys. An item that drops off the list and comes back within 12 hours is not announced twice (`scanner.realertHours` in `config.json`), and `scanner.alerts: false` turns these messages off. What has been announced is kept in `data/scan-alerts.json`. If Discord refuses a message, the next scan sends it again.

## Run it by hand

```
node scrape.mjs --dry-run   # print the current prices, write nothing
node scrape.mjs             # record a point
node local-run.mjs          # record a point and push it
```

Needs Node 18 or newer. No dependencies.
