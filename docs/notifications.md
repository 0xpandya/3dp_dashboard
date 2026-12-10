# Admin notifications

On every new print request (and on failures, stops at the printer, prints not started,
auto-print decisions that need a human, lost printer connections) the bridge notifies admins.
The dashboard also shows a live badge, flashes new requests and plays a sound
(tap **Sound on** once per device; browsers block sound until you interact).

Note: push notifications are sent by the **bridge**, so they need the bridge to be running.
The dashboard badge works regardless.

## ntfy.sh (default)
1. Pick a long, unguessable topic, e.g. `quickprint-7f3k29xq` (anyone who knows it can read it).
2. Dashboard → **Settings → Notifications** → enter the topic → **Send test notification**.
3. Every admin installs the ntfy app (Android / iOS / web) and subscribes to the topic.
4. Self-hosting ntfy? Put your server URL in *ntfy server*.

`NTFY_TOPIC` in the bridge `.env` is only a fallback if the topic in Settings is empty.

## Telegram (alternative, can run together with ntfy)
1. Message [@BotFather](https://t.me/BotFather) → `/newbot` → copy the bot token.
2. Create a group with all admins and add the bot.
3. Send a message in the group, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `chat.id` (a negative number for groups).
4. In `bridge/.env`: `TELEGRAM_BOT_TOKEN=...` and `TELEGRAM_CHAT_ID=...`, restart the bridge.
