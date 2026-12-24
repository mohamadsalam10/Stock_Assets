# Stock and Assets

A website that tracks stock and assets, plus an API that lets employees record changes by WhatsApp through n8n.

```
WhatsApp or n8n chat  →  n8n (AI reads the message)  →  /api/bot/record  →  Postgres  →  website updates
```

| Folder | What is in it |
| --- | --- |
| `public/` | The website |
| `server/` | The backend. `stock.js` holds all stock rules, `bot.js` is the API for n8n |
| `n8n/` | Two workflows to import: chat test, and WhatsApp |
| `test/` | Automated tests, run with `npm test` |

## Run it on your computer

You need Node 20 or newer. You do not need to install a database.

```
npm install
npm start
```

Open http://localhost:3000 and sign in with `admin@example.com` / `admin12345`.

## Part 1: Render

1. Create an empty **private** repository on GitHub and upload everything in this folder. `render.yaml` must be at the top level.
2. In Render choose **New > Blueprint** and select the repository.
3. Render asks for `ADMIN_EMAIL` and `ADMIN_PASSWORD` (8 characters or more). Choose **Apply** or **Deploy**.
4. When it is live, open the address (`https://something.onrender.com`) and sign in.
5. Open the web service, then **Environment**, and copy `BOT_API_KEY`. n8n needs it.

Limits of the free plan:

- The website sleeps after 15 minutes without visitors. The next visit or message takes about a minute.
- **The free database expires 30 days after you create it.** For a longer test, create a free database at neon.com and put its connection string in `DATABASE_URL`.

## Part 2: n8n chat test

1. In n8n create a workflow, open the menu (three dots) and choose **Import from file**. Select `n8n/1-chat-test.json`.
2. Open the **Message** node. Put your Render address in `appUrl`. Leave `phone` as `971500000001`, which is the sample employee "Movers crew member 1".
3. Open **Who is it**. Under **Header Auth** create a credential:
   - Credential name: `Stock app key`
   - Name: `x-api-key`
   - Value: the `BOT_API_KEY` from Render
4. Choose the same credential in **record_change** and **look_up**.
5. Open **AI model** and create a Google Gemini credential with a key from https://aistudio.google.com/apikey. If the model in the node is not in your list, choose another Flash model. You can also delete this node and connect a different chat model, such as OpenAI or Anthropic.
6. Click **Open chat** and write as an employee would. Keep the website open next to it: it updates within about 8 seconds.

Try these:

| Message | What should happen |
| --- | --- |
| I took a box | It asks which box and where it is going |
| medium, for the JLT move | Medium box goes down by 1 |
| took 10 large boxes and 2 tapes for the Marina move | Two changes |
| that was a mistake | Both changes are undone |
| 50 rolls of tape arrived | Packing tape goes up by 50 |
| move 20 medium boxes from WH84 to WH90 | WH84 down, WH90 up |
| send tablet 520191 to DIP9 | The tablet moves to DIP9 |
| I took tablet 520190 | The tablet is in your custody |
| I returned one t-shirt | It goes back to WH90 |
| who has tablet 520187? | Warehouse staff 4 |
| how many medium boxes are left? | The current number and warehouse |
| I took 5000 medium boxes for JLT | Refused, there are not enough |

To write as somebody else, change `phone` in **Message** to that employee's number.

## Part 3: WhatsApp, after the test

**The phone number.** A number that is in use on the WhatsApp Business app can be connected to the API only by deleting its app account or through a Meta partner that supports "coexistence". Deleting it loses the chat history. The simplest choice is a separate SIM for stock messages. Employees write to this number in a private chat, not in a group.

1. At https://developers.facebook.com create a **Business** app and add **WhatsApp**. Meta gives you a free test number to try first.
2. Under **App settings > Basic**, copy the **App ID** and **App secret**.
3. Under **WhatsApp > API setup**, copy the **WhatsApp Business Account ID** and an access token. The token on that page is temporary. For real use, create a system user in Meta Business settings and generate a token with `whatsapp_business_messaging` and `whatsapp_business_management`.
4. In n8n import `n8n/2-whatsapp.json`. Set `appUrl`, the `Stock app key` credential and the AI credential as in part 2.
5. **WhatsApp in**: create a credential with the App ID as Client ID and the App secret as Client Secret.
6. **WhatsApp out**: create a credential with the access token and the WhatsApp Business Account ID.
7. In the website, open **Employees** and give each person their WhatsApp number. A number that is not listed is refused.
8. Publish the workflow and send a message from a listed phone.
9. When it works, add your company number under **WhatsApp > API setup** and set the Meta app to **Live**. The workflow answers from whichever number received the message.

If no message arrives in n8n: the n8n address must be public with HTTPS, and Meta keeps only one webhook for each app, so testing from the editor replaces the published one until you publish again.

## Moving to your own server

1. Install Node 20 or newer and Postgres, and create an empty database.
2. Copy this folder, run `npm ci --omit=dev`, and set the values from `.env.example`.
3. Run `npm start` as a service (`node --env-file=.env server/index.js` reads a `.env` file).
4. Put nginx or Caddy with HTTPS in front of it, and pass the `X-Forwarded-Proto` and `X-Forwarded-For` headers.
5. Change `appUrl` in the n8n **Message** node and the value of `Stock app key`.

Use `SAMPLE_DATA=false` for the real database, so it starts empty.

## Rules worth knowing

- No approvals. Every change is saved with who, when, what and where, and marked when it came from WhatsApp.
- **Take out** is for consumables. **Give** is for assets, which stay under the employee's name until they are returned.
- Consumables sent to another branch count as used, as in the prototype. Only assets are counted at other branches.
- Undo adds a reversing entry, so history is never deleted. By WhatsApp it reverses the person's last message from the past 24 hours.
- The same message delivered twice is counted once.
- Stock can never go below zero.

## API for n8n

Send `POST` with JSON and the header `x-api-key`. Every call needs `phone`, the number of a listed employee. Problems come back as `{"ok": false, "message": "..."}`.

| Address | Fields |
| --- | --- |
| `/api/bot/context` | Returns the employee's name, items, warehouses and employees |
| `/api/bot/lookup` | `what`: stock, custody or movements. `search` |
| `/api/bot/record` | `action`: take, transfer, give, add, return or undo. `item`, `quantity`, `size`, `serials`, `from_warehouse`, `to_warehouse`, `destination`, `employee`, `reason`, `condition`, `outcome`, `message_id` |

```
curl -X POST https://YOUR-APP.onrender.com/api/bot/record \
  -H "x-api-key: YOUR_KEY" -H "content-type: application/json" \
  -d '{"phone":"971500000001","action":"take","item":"Medium box","quantity":1,"destination":"JLT move"}'
```
