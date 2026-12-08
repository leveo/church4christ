# Text messages (SMS and Signal)

> **December 2026 snapshot; verify before rollout.** Provider rules, prices and registration
> times change often. Check each provider's own documentation, linked below, before a church
> relies on text messages. Local fixtures and the dev log do not prove live delivery.

Church4Christ can send short text notices to members who opted in on their profile. A super
admin chooses **one** provider for the whole installation under **Settings → Text messages**
(`/admin/settings/sms`):

| Provider | What members receive | Good fit when | Main hurdle |
| --- | --- | --- | --- |
| **Twilio** | SMS | You want the widest reach and a pay-as-you-go account | US numbers need A2P 10DLC or toll-free verification before sending |
| **Brevo** | SMS | You already use Brevo for email, or send mostly outside the US | US and Canada need a registered toll-free number; Brevo bills SMS credits |
| **Signal** | Signal messages (not SMS) | Members already use Signal and you can run a small server | No official API: you host a `signal-cli` gateway yourself |

Today the text channel carries **Service Planning** notices (scheduled, changed, cancelled)
and reminders, in addition to the existing emails, so volunteers who opted in also see them on
their phone.

## How it works

- **Opt-in only.** Every person starts with text messages off. Members turn them on in their
  profile (`/<locale>/profile#sms`), which needs a phone number on the profile. The opt-in time
  is stored in `people.sms_opt_in_at`. Nobody is opted in by an upgrade or an import.
- **One provider, installation-wide.** Provider choice and sender details live in the
  `sms_settings` table. API keys and tokens are **Worker secrets**, never stored in the
  database, typed into the admin form, or written to logs.
- **Phone numbers.** Numbers are normalized to E.164 (`+15551234567`). A number typed without a
  leading `+` uses the **default country calling code** from settings (1 for the US and Canada).
- **Log.** Every attempt is recorded in `sms_log` with the provider, result and the provider's
  message id or error. The admin page shows the latest attempts. "Accepted" means the provider
  took the message, not that the phone received it.
- **Opt-out.** A member can untick the box at any time. When Twilio reports that a recipient
  replied STOP (error 21610), Church4Christ turns that person's opt-in off automatically. Brevo
  and Signal opt-outs are not read back yet, so a member who replies STOP there should also
  untick the box, and staff should honor opt-out requests they receive.
- **Length.** Messages are trimmed to 640 characters. Notices in Chinese, Japanese, Korean or
  other non-Latin scripts use more SMS segments per message, which costs more with Twilio and
  Brevo.
- **Language.** The text goes out in the person's preferred site language, with the usual
  fallback to the default language and then English.

## Set up a provider

Do these steps once per installation. Replace `church4christ` with your Worker name if it
differs, and run the commands from the project folder. `wrangler secret put` prompts for the
value so it never appears in shell history.

### Twilio

1. Create a Twilio account and buy a phone number that can send SMS, or create a
   **Messaging Service** with a sender pool.
2. **US recipients:** register for [A2P 10DLC](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc)
   (brand and campaign, including how members opt in) or complete
   [toll-free verification](https://www.twilio.com/docs/messaging/compliance/toll-free/console-onboarding).
   Unregistered US traffic is blocked or filtered. Describe the opt-in as "members tick a box on
   their church profile; the phone number is the one they entered".
3. Set the secrets:

   ```sh
   npx wrangler secret put TWILIO_ACCOUNT_SID
   npx wrangler secret put TWILIO_AUTH_TOKEN
   ```

4. In **Settings → Text messages**, choose **Twilio** and enter the sending number (E.164) or the
   Messaging Service SID (`MG…`). When both are set, the Messaging Service is used.

API used: `POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json`
([docs](https://www.twilio.com/docs/messaging/api/message-resource#create-a-message-resource)).

### Brevo

1. In your Brevo account, buy SMS credits.
2. **Sender:** enter an alphanumeric sender name (up to 11 letters and digits) or a numeric
   sender (up to 15 digits). Some countries require a pre-registered Sender ID; accounts created
   after March 2026 register Sender IDs per country in Brevo.
3. **US and Canada:** Brevo requires a registered toll-free number with proof of opt-in before
   sending there. Registration can take several weeks. See Brevo's
   [SMS documentation](https://developers.brevo.com/reference/sendtransacsms).
4. Set the secret:

   ```sh
   npx wrangler secret put BREVO_API_KEY
   ```

5. In **Settings → Text messages**, choose **Brevo** and enter the sender.

Church4Christ sends Brevo messages as `transactional` with the tag `church4christ`. It does not
add a STOP footer, because Brevo treats a message with an unsubscribe code as marketing.

API used: `POST https://api.brevo.com/v3/transactionalSMS/send`.

### Signal

Signal has **no official business API**. Church4Christ talks to a self-hosted
[`signal-cli-rest-api`](https://github.com/bbernhard/signal-cli-rest-api) gateway, an
open-source wrapper around `signal-cli`. Choose this only if someone at the church can run and
look after a small server.

1. Get a phone number dedicated to the church (not someone's personal Signal number) and run the
   gateway in Docker on a machine that stays online. Register or link that number with Signal
   following the gateway's README.
2. **Protect the gateway.** It has no built-in authentication: anyone who reaches it can send as
   your number. Publish it only through a reverse proxy that requires a bearer token, or through
   a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
   protected by Cloudflare Access with a service token. It must be reachable from the Worker at a
   public `https://` address.
3. Set whichever secrets your protection uses:

   ```sh
   npx wrangler secret put SIGNAL_API_TOKEN              # sent as Authorization: Bearer
   npx wrangler secret put SIGNAL_ACCESS_CLIENT_ID       # Cloudflare Access service token
   npx wrangler secret put SIGNAL_ACCESS_CLIENT_SECRET
   ```

   All three are optional to the code, but a gateway without any of them is open to the
   internet. Do not run it that way.
4. In **Settings → Text messages**, choose **Signal**, enter the gateway address
   (`https://…`, no path) and the Signal number registered on it.

Recipients must have Signal installed on the phone number in their profile. Messages to people
without Signal fail and appear in the log. Signal may rate-limit or ask the gateway to solve a
captcha when it sends many messages from a new number. Keep `signal-cli` up to date, because
Signal retires old client versions.

API used: `POST {gateway}/v2/send` with `{ message, number, recipients }`.

## Send a test

After saving, use **Send a test message** on the same page with your own phone number. The
result and any provider error appear in the log table. A test message costs the same as any
other message with Twilio and Brevo.

## Local development

Set `SMS_DEV_LOG=1` in `.dev.vars` while running `npm run dev`. Messages are then printed to the
terminal with the phone number masked, logged as `devlog`, and not sent. It has no effect in a
deployed Worker.

## Secrets and settings reference

| Name | Kind | Used by |
| --- | --- | --- |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Worker secret | Twilio (required) |
| `BREVO_API_KEY` | Worker secret | Brevo (required) |
| `SIGNAL_API_TOKEN` | Worker secret | Signal (optional bearer token) |
| `SIGNAL_ACCESS_CLIENT_ID`, `SIGNAL_ACCESS_CLIENT_SECRET` | Worker secret | Signal (optional Cloudflare Access service token) |
| `SMS_DEV_LOG` | `.dev.vars` | Local development only |
| `provider`, `twilio.from`, `twilio.messaging_service_sid`, `brevo.sender`, `signal.url`, `signal.number`, `country_code`, `notify.planning` | `sms_settings` rows | Saved from the admin page |

## Not included yet

- Reading replies and delivery receipts (status webhooks) from Brevo and Signal.
- Text messages for other notices, such as serve requests, registrations or workflows.
- Bulk or marketing texts. The text channel is for transactional notices to people who opted in.
