# Orb Watch

Tracks the Divine Orb and Exalted Orb list prices on timesaver.gg's Path of Exile 2 page and says whether the price is still dropping or has leveled off.

- `scrape.mjs` reads the two prices and appends a point to `data/history.json`. A GitHub Action runs it every hour.
- `index.html` charts the history and makes the call. `signals.mjs` holds the logic both share.
- `config.json` holds shared settings:
  - `targets.divine` is a price per orb, `targets.exalted` a price per 100. When the store price reaches one, the page flags it and Discord gets a message.
  - `pageUrl` is appended to Discord messages.
  - `dropAlertPct` is the 24-hour drop that triggers a Discord message (0.10 = 10%).
  - `note` is a line of context shown at the bottom of the page.

## Discord alerts

Optional. Create a webhook in a Discord channel (Channel settings → Integrations → Webhooks), then save it as a repo secret named `DISCORD_WEBHOOK_URL`. Without it the tracker still records prices; it just doesn't post.

Messages go out when a price reaches a target in `config.json`, drops 10% or more in 24 hours (once a day at most), or levels off after falling.

## Run it by hand

```
node scrape.mjs --dry-run   # print the current prices, write nothing
node scrape.mjs             # record a point
```

Needs Node 18 or newer. No dependencies.
