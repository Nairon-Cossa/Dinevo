# Dinevo: from installation to first restaurant

## 1. Local demonstration (no payment, no cloud account)

Use the README. All actions are test actions. The database is a local file `data/dinevo.sqlite`, not an online service. The server stays on while the terminal is running. On a different phone, localhost means the phone itself; it cannot access the laptop's localhost. Do not use the test domain or localhost QR on printed signs.

### First login

- Agency: default `admin@dinevo.local`, password generated once by `npm run setup`. You can set your real email on first setup: `npm run setup -- --email=you@example.com`. Email delivery/verification is not included; this is just the login name.
- Demo: `owner@demo.local` / `DinevoDemo!2026`. Only on a separate local test database. Do not use it on the public internet.
- If you lose a demo-only agency password, make a backup, then stop the server, move the local `data` folder to `data-old`, and run setup again. This creates an empty database; never do this to a live database. Live recovery: restore from verified backups or use a controlled administrator recovery procedure by a qualified operator. Owners can be reset from the agency console. Staff reset by owners.

## 2. Creating and setting up a paying restaurant

1. Sign in as the platform administrator. Open **Restaurantes e subscrições**. Click **+ Restaurante**.
2. Enter restaurant name, unique lowercase slug (e.g. `casa-maputo`), owner email and temporary password (12+ characters), plan and paid days. Only activate after the contract and payment are verified. Share temporary password securely; tell the owner to change it using **Alterar palavra-passe**. Changing the password signs out old sessions.
3. Restaurant owner signs in at the same URL. Open **Configurações** and enter real brand colour, description, address, hours, phone, logo HTTPS URL, review link, and merchant wallet numbers if wanted. Enable card at counter only if they have their own card terminal.
4. Open **Menu e produtos**. Add product categories, price in MT (e.g. 550, not 55000), description, verified ingredients/allergens, availability and product photograph. The app stores prices in centavos. Product stock is optional; if enabled it decreases as orders are placed and is restored on eligible cancellation. Ingredient inventory is separate; there is no automatic recipe depletion.
5. Open **Mesas e QR**, add every table. Enterprise restaurants create branches first, then associate tables and products with branches. Download the SVG QR files and print them only after final public URL is configured. Scan each printed QR.
6. Open **Equipa**. Create a separate account for each staff member; no shared passwords. Owner sees all included modules. Manager manages operations; waiter sees orders/service/reservations; kitchen sees tickets only; cashier sees orders/payment/loyalty; marketing sees loyalty/insights/campaigns. Exact role definitions are in `src/plans.js`.
7. Use **Pedidos / POS** for a waiter-entered order, or scan QR to order as a guest. Advance through New -> Accepted -> Preparing -> Ready -> Served. Kitchen cannot mark served or access payment data. Only owner/manager can cancel eligible unpaid orders. Paid orders cannot be cancelled in this release; refunds must be handled outside the app and reconciled under an agreed support process.
8. **Pagamentos**: verify money in the restaurant's actual wallet/terminal/till. Enter exact amount and verified reference. Cash does not need a provider reference. Never trust a screenshot or mark an unverified payment as paid. No PIN or card number is collected. Loyalty points are credited on verified payment if the customer has a phone number. Marketing opt-in requires confirmation by staff. Rewards can be redeemed at the cashier after identity verification. Do not use the app as a statutory invoice system.
9. **Reservas**: customer requests are pending, not confirmed. Staff can confirm, seat, cancel or complete. Manage capacity and conflicts manually. **Chamadas de mesa** shows requests to resolve.
10. **Inventário**: set quantities and minimums, record movements with reasons. Use separate stocktake procedures for ingredient consumption, recipe costing and loss detection; this version is not a full accounting/POS fiscal package.
11. Agency renews via **Subscrição** on the tenant row. Enter new paid days and confirmed amount/reference. The expiry uses a UTC timestamp displayed in Maputo time. Suspension blocks public menu and all protected operations; agree grace period and data-export rights in the contract. Do not suspend during active service without notice and a recovery plan. Reactivate when resolved. Data is retained, not erased.

## 3. AI integration (optional)

1. Create an API account at https://platform.openai.com/ with billing enabled. ChatGPT subscription does not include API usage.
2. Create a server API key, never share it with a restaurant or place it in browser JS. In `.env`, set `OPENAI_API_KEY=...` and `OPENAI_MODEL` to a model that your account supports (default `gpt-4.1-mini`). Restart.
3. Only Premium/Enterprise public menus can use the assistant. It gets up to 150 available catalog entries and a bounded question. It will be instructed to use the restaurant's menu and not certify allergy safety. Without API key it returns local catalogue suggestions. The external model is not guaranteed to follow every instruction; review outputs, and always refer allergy questions to staff.
4. Set provider spending alerts/limits and monitor usage. Current request limits are process-local/IP-based, not per-tenant cost budgets. Add cost quotas before broad public launch.

Reference: https://developers.openai.com/api/reference/responses/overview

## 4. WhatsApp Business (optional; requires approved account)

1. Each restaurant needs its own Meta Business setup and approved WhatsApp Business sender, Phone Number ID, access token and approved templates in the correct language. Use https://developers.facebook.com/docs/whatsapp/ and follow the current Cloud API onboarding.
2. Set `META_API_VERSION` in the server `.env` to the API version supported by the app; restart. Setup generates `SECRET_KEY` for credential encryption. Preserve it securely, including separate offsite backup; loss prevents decrypting stored tokens.
3. The restaurant owner goes to **Integrações**, stores the Phone Number ID and access token. Never paste credentials into public code or logs.
4. Create approved templates **without variable parameters** in Meta. Use **Campanhas** to add a campaign with exact template name, language (e.g. approved `pt_PT`), and segment: all consented, recurring, 30-day inactive or birthdays. Provide a date/time to schedule and explicitly click Agendar. The server checks due campaigns every 30 seconds while running. To run now, leave the schedule blank and click Enviar. To cancel a future schedule, click Desagendar.
5. Campaigns cap at 100 eligible recipients; no automated retries. An interrupted `sending` state needs manual provider reconciliation before another campaign. `sent` means provider accepted the request, not delivery or read receipt. Template creation, webhook delivery reporting and full automated recurring journeys are not included.
6. Record marketing consent at checkout and confirm ownership/consent at the cashier. Opt-out via the restaurant customer panel or private order tracking link. Use only permitted contact data and honour withdrawal. Provider charges apply.

## 5. Payment providers

This release supports customer choice of M-Pesa, e-Mola, cash or card at the restaurant, with manual confirmation. There is no automatic wallet debit or online card payment. Apply for merchant API access directly with Vodacom or an approved local gateway and with the e-Mola provider; obtain credentials, approved settlement account, sandbox and exact signed webhook/status specifications. Validate real settlement, idempotency, timeouts, reversals/refunds, fee allocation, security and currency before enabling automated confirmation. Do not assume a gateway is licensed or suitable without checking.

Official M-Pesa information: https://www.vm.co.mz/m-pesa/artigo/api-aberta-do-m-pesa

## 6. Backups

Local: `npm run backup` creates a transactionally consistent SQLite backup under `backups/`. Keep daily encrypted offsite backups. The database contains customer records and credential ciphertext, so do not publish it to GitHub. The .env file contains secrets; back it up separately with restricted access. Stop the server before restoration; move the current database and its WAL/SHM files to a safe archive; copy a verified backup into `data/dinevo.sqlite`; start and validate. Restore drills should use an isolated test environment. See deployment guide for Docker.

## 7. Troubleshooting

- `node` not recognised: reinstall Node LTS and reopen the terminal.
- `npm.ps1 cannot be loaded`: use Command Prompt or `npm.cmd`.
- SQLite experimental warning: expected on some Node 22 versions; tests still run. Update to a supported patched Node release; validate before upgrade.
- Address already in use: set another PORT and PUBLIC_URL in `.env`, restart. Do not use two processes on the same database.
- Permission denied/403: verify restaurant plan, paid date, role and login. A locked page isn't a bug if the plan excludes it.
- QR opens localhost on phone: deploy to HTTPS domain and regenerate QR. For controlled LAN tests only, set HOST=0.0.0.0 and PUBLIC_URL to the laptop LAN IP and port, and allow that port only on a private network. Use test accounts, not actual customer data over HTTP. Some browser secure-context features won't work on LAN HTTP.
- AI/WhatsApp 503: check credentials/config and restart. Never include tokens in support messages.
- Internet interruption: app shows offline screen. No offline order queue. Check existing order status before resubmitting; avoid duplicate payment.
