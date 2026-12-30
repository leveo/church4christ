# QuickBooks Online for expenses

Both parts of this page are optional. [Expenses](features/expenses.md) works without QuickBooks.

| | [Built-in connection](#connect-the-site) | [Plugin for AI agents](#use-the-plugin) |
| --- | --- | --- |
| Runs | In your site | In Claude Code or OpenAI Codex on your computer |
| Does | Sends each paid expense to QuickBooks | Prepares the budget file; compares paid expenses with the books |
| Changes QuickBooks | Creates expenses and checks | Reads only, unless you allow creating |
| Needs | An Intuit app and four Worker secrets | An Intuit app and Intuit's MCP server on your computer |

> **Not tested against a live company.** The repository's tests use invented records and a local
> double of the QuickBooks API. Try it with a sandbox company first, then with one small expense.

Church4Christ is not affiliated with Intuit.

## Create an Intuit app

1. Sign in at [developer.intuit.com](https://developer.intuit.com) and create an app with the
   **Accounting** scope (`com.intuit.quickbooks.accounting`).
2. An app has **development** keys, which work with sandbox companies only, and **production**
   keys, which Intuit gives you after a questionnaire about the app.

Use one app for the site and another for the plugin. Then removing one does not disconnect the
other.

## Connect the site

### Add the keys

Add the redirect address to the app, with your own domain. It must match exactly:

```text
https://church.example/admin/giving/expenses/quickbooks/callback
```

Intuit accepts `http://localhost` for development keys only. The address is built from
`APP_ORIGIN`, so that variable has to be your public address.

Store the secrets on the Worker. Each command asks for the value, so it does not end up in your
shell history:

```bash
# Create a key for encrypting the QuickBooks sign-in. Keep a copy in your password manager.
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
npx wrangler secret put QUICKBOOKS_TOKEN_KEY
npx wrangler secret put QUICKBOOKS_CLIENT_ID
npx wrangler secret put QUICKBOOKS_CLIENT_SECRET
npx wrangler secret put QUICKBOOKS_ENVIRONMENT   # sandbox or production
```

Without `QUICKBOOKS_ENVIRONMENT` the site uses the sandbox. Add `-c <config>` if your deployment
uses its own Wrangler file. For local development use `.dev.vars`; see `.dev.vars.example`.

### Connect and choose accounts

1. Open **Giving → Expenses → QuickBooks** and choose **Connect QuickBooks**. Sign in at Intuit and
   pick the company. A company in another currency than your giving currency is refused.
2. Choose the bank account that checks, transfers and cash are paid from, and the card account.
3. Choose an expense account for each budget code, and a class if you use classes.
4. Send one expense from the list and look at it in QuickBooks.
5. If you like, turn on **Send paid expenses automatically**. The five-minute job then sends new
   payments. Older ones stay in the list for you to choose.

### What is sent

One QuickBooks **Purchase** per paid expense: a check, a credit card charge, or, for a transfer or
cash, a cash expense. It has the payment date and one line per row with the account of its budget
code. The check number, or else the expense number, is the document number. The memo starts with
the expense number, then the payee and the purpose. If a vendor with exactly the payee's name
exists, it is linked; vendors are never created. Receipts are not sent.

The connection only goes one way. The site does not read changes from QuickBooks, and it does not
look for entries you made by hand. Before the first time, check that the listed expenses are not
already there.

### If something goes wrong

- **Not accepted.** The reason is on the page. Usually an account is missing. Correct it and send
  again. No answer from QuickBooks is tried again with the same request id, so QuickBooks does not
  book it twice.
- **Sign in again.** Intuit ends a sign-in that is unused for 100 days, or after five years, or
  when someone removes the app. Choose **Sign in to QuickBooks again**; your account choices are
  kept.
- **A wrong entry in QuickBooks.** Correct or delete it there. An expense that was sent cannot be
  undone here.
- **`QUICKBOOKS_TOKEN_KEY` was changed or lost.** The saved sign-in cannot be read anymore. Set a
  new key and sign in again.

The sign-in is stored encrypted. **Disconnect** ends it at Intuit and deletes it here.

## Use the plugin

The `quickbooks-expenses` plugin has two skills:

- **prepare-budget** reads a QuickBooks budget, or your expense accounts, and writes the CSV for
  **Giving → Expenses → Budget**. You check the preview and save it.
- **reconcile-expenses** compares the CSV export of paid expenses with the purchases in QuickBooks
  and lists what is missing or different. It can create missing purchases if you allow it and
  confirm the list.

They use Intuit's own open-source
[QuickBooks Online MCP server](https://github.com/intuit/quickbooks-online-mcp-server). You install
it and sign in yourself; the plugin holds no address, key or sign-in. We do not include Intuit's
hosted MCP server, because Intuit has announced that it is being retired.

**Before you connect:** what the agent reads, such as account names, payees, purposes and amounts,
passes through your AI vendor. Settle with whoever is responsible for your church's finances that
this is allowed, and turn off training on your conversations.

### Install the MCP server

Follow [Intuit's instructions](https://github.com/intuit/quickbooks-online-mcp-server#readme). In
short: clone it outside your Church4Christ checkout, then

```bash
npm install && npm run build
cp .env.example .env      # fill in the client id and secret of your app
npm run auth              # sign in once; the server keeps the sign-in in .env
```

Production keys need a public HTTPS address for this first sign-in; Intuit's page explains how.

Add these lines to the same `.env`, so that the agent can only read:

```text
QUICKBOOKS_DISABLE_WRITE=true
QUICKBOOKS_DISABLE_UPDATE=true
QUICKBOOKS_DISABLE_DELETE=true
```

The server gives `.env` precedence over settings in the agent, so this is the place to change them.
`.env` holds a key to your books: do not commit or share it.

Register the server under the name `quickbooks`, with the path of your clone:

```bash
claude mcp add --scope user quickbooks -- node <clone>/dist/index.js     # Claude Code
codex mcp add quickbooks -- node <clone>/dist/index.js                   # OpenAI Codex
```

### Install the plugin and run it

```bash
# Claude Code
claude plugin marketplace add EquipWorks/church4christ
claude plugin install quickbooks-expenses@church4christ

# OpenAI Codex
codex plugin marketplace add EquipWorks/church4christ
codex plugin add quickbooks-expenses@church4christ
```

In Claude Code run `/quickbooks-expenses:prepare-budget` or
`/quickbooks-expenses:reconcile-expenses`. In Codex type `$` and choose the skill.

### Let it create purchases

Do this only if the site is **not** connected to QuickBooks. Otherwise the same payment could be
entered twice. Set `QUICKBOOKS_DISABLE_WRITE=false`, keep the other two lines, and restart the
agent. That turns on every `create_*` tool of the server, not only purchases, so leave tool
confirmations on in your agent and set it back to `true` afterwards.
