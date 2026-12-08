# Text messages (SMS and WhatsApp)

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
| **WhatsApp** | WhatsApp messages (not SMS) | Most members already use WhatsApp | Needs a Meta business account and an approved message template |

WhatsApp goes through Meta's official
[WhatsApp Business Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api); there is
no self-hosted gateway to run.

## Which notices go by text

Every kind of notice still goes by email. Texts are an extra channel, chosen per kind of
notice, in two places:

1. **The church decides which kinds may use text** (super admin, under **Settings → Text
   messages** or **Email & text announcements → Notices and branding**):

   | Notice | Default | Why |
   | --- | --- | --- |
   | **Announcements** sent by staff from the [Announcements module](features/announcements.md) | Email **and** text | Occasional and sent on purpose |
   | **Service Planning** schedule notices (scheduled, changed, cancelled) | Email only | Frequent |
   | **Service Planning** reminders before each serving date | Email only | Frequent |

2. **Each member decides what reaches their phone.** The profile (`/<locale>/profile#sms`)
   shows one checkbox per kind the church allows. Ticking any box turns text messages on;
   unticking all of them turns them off. A kind the church later turns off stays in the
   member's choice but is not sent.

## Cost estimate

Under **Settings → Text messages → Cost estimate**, enter the price your provider charges for
one message to the country most members are in, and its currency. Copy it from the provider's
pricing page; prices differ by country and change.

Before an announcement goes out, its preview shows:

- how many people get the email and how many get the text;
- for SMS (Twilio, Brevo): how many **segments** each text takes. A text using only basic Latin
  characters fits 160 characters in one segment (153 each when split). Any Chinese, Japanese,
  Korean or emoji character switches the whole text to 70 per segment (67 each when split).
  Carriers bill each segment;
- for WhatsApp: one message per person, because Meta prices WhatsApp per delivered template
  message, not per segment;
- the estimate: recipients × segments (or messages) × price. With no price set, only the counts
  are shown.

The estimate is a guide, not a bill: carrier fees, taxes, failed deliveries and currency
conversion are not included.

## How it works

- **Opt-in only.** Every person starts with text messages off. Nobody is opted in by an upgrade
  or an import. The opt-in time is stored in `people.sms_opt_in_at` and the chosen kinds in
  `people.sms_topics`.
- **One provider, installation-wide.** Provider choice, sender details, the notice switches and
  the price live in the `sms_settings` table. API keys and tokens are **Worker secrets**, never
  stored in the database, typed into the admin form, or written to logs.
- **Phone numbers.** Numbers are normalized to E.164 (`+15551234567`). A number typed without a
  leading `+` uses the **default country calling code** from settings (1 for the US and Canada).
- **Branding.** Every text starts with the organization's label (the site name unless changed)
  and can end with a short signature. See [Announcements](features/announcements.md#branding).
- **Log.** Every attempt is recorded in `sms_log` with the provider, result and the provider's
  message id or error. "Accepted" means the provider took the message, not that the phone
  received it.
- **Opt-out.** A member can untick the boxes at any time. When Twilio reports that a recipient
  replied STOP (error 21610), Church4Christ turns that person's texts off automatically. Brevo
  and WhatsApp opt-outs are not read back yet, so staff should honor opt-out requests they
  receive and untick the member's choice.
- **Length.** Notices are trimmed to 640 characters; an announcement's text is limited to 480
  characters plus the label and signature.
- **Language.** Notices go out in the person's preferred site language, with the usual fallback
  to the default language and then English. Announcements go out as staff wrote them.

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
   their church profile for each kind of notice; the phone number is the one they entered".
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

### WhatsApp

WhatsApp only lets a business start a conversation with an **approved message template**, so
Church4Christ sends every notice through one template whose body is a single variable that
carries the notice text.

1. In [Meta Business Suite](https://business.facebook.com/), create (or use) a business
   portfolio, then a WhatsApp Business Account with a phone number dedicated to the church. A
   number already used in the WhatsApp app needs Meta's migration or coexistence steps first.
   Complete **business verification** to raise the daily sending limit beyond the starter tier.
2. In WhatsApp Manager, create a message template:
   - **Category:** Utility (notices about something the member signed up for). Do not use
     Marketing; Meta prices and filters marketing templates differently.
   - **Body:** exactly one variable, `{{1}}`, with sample text such as "You're scheduled for
     Sunday worship on May 4. Please arrive by 9:15."
   - **Language:** note its code (`en_US`, `zh_CN`, …). One template language is used for every
     notice.

   Wait until Meta approves it.
3. Create a **System User** in Business Settings, give it the WhatsApp Business Account, and
   generate a token with the `whatsapp_business_messaging` permission. Set it as a secret:

   ```sh
   npx wrangler secret put WHATSAPP_ACCESS_TOKEN
   ```

4. In **Settings → Text messages**, choose **WhatsApp** and enter the **phone number ID** (a
   long number shown in WhatsApp Manager, not the phone number itself), the template name, and
   its language code.

Recipients must have WhatsApp on the phone number in their profile. Messages to people without
WhatsApp, or who blocked the church's number, fail and appear in the log. Meta charges per
delivered template message by country and category; check
[WhatsApp pricing](https://developers.facebook.com/docs/whatsapp/pricing) before you set the
price per message. Some non-profit programs get reduced or free messaging; confirm eligibility
with Meta rather than assuming it.

API used: `POST https://graph.facebook.com/v23.0/{phone-number-id}/messages` with a `template`
message ([docs](https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages)).

## Send a test

After saving, use **Send a test message** on the same page with your own phone number. The
result and any provider error appear in the log table. A test message costs the same as any
other message.

## Local development

Set `SMS_DEV_LOG=1` in `.dev.vars` while running `npm run dev`. Messages are then printed to the
terminal with the phone number masked, logged as `devlog`, and not sent. It has no effect in a
deployed Worker.

## Secrets and settings reference

| Name | Kind | Used by |
| --- | --- | --- |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Worker secret | Twilio (required) |
| `BREVO_API_KEY` | Worker secret | Brevo (required) |
| `WHATSAPP_ACCESS_TOKEN` | Worker secret | WhatsApp (required; System User token) |
| `SMS_DEV_LOG` | `.dev.vars` | Local development only |
| `provider`, `twilio.from`, `twilio.messaging_service_sid`, `brevo.sender`, `whatsapp.phone_number_id`, `whatsapp.template`, `whatsapp.language`, `country_code` | `sms_settings` rows | Provider settings, saved from the admin page |
| `notify.announcement`, `notify.planning`, `notify.planning_remind` | `sms_settings` rows | Which notices may go by text (`1`/`0`; empty uses the default) |
| `cost.per_message`, `cost.currency` | `sms_settings` rows | Cost estimate |

## Not included yet

- Reading replies, opt-outs and delivery receipts (status webhooks) from Brevo and WhatsApp.
- Text messages for other notices, such as serve requests, registrations or workflows.
- Marketing texts. Announcements go only to members who chose announcement texts.
