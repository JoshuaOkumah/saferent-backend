# Payments (Bachs)

RentSafe takes rent through Bachs **destination charges**. The tenant pays a
hosted checkout. Bachs puts the landlord's share in the landlord's connected
account and RentSafe's `platform_fee` in RentSafe's balance. RentSafe never
holds rent.

All code is in `src/payments/`. `providers/bachs.provider.js` is the only file
that calls Bachs, and `payment.service.js` is the only place a payment's status
changes.

## Environment

| Variable                 |                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `BACHS_ENV`              | `sandbox` (default) or `live`. `live` is refused unless `NODE_ENV=production`.                           |
| `BACHS_SECRET_KEY`       | `sk_sandbox_…` in sandbox. The prefix must match `BACHS_ENV`.                                            |
| `BACHS_WEBHOOK_SECRET`   | The endpoint's signing secret (or the one `bachs listen` prints).                                        |
| `PAYMENTS_CARDS_ENABLED` | `false` by default. Cards are offered only up to ₦500,000.                                               |
| `PAYMENTS_RETURN_URL`    | Optional public base URL for checkout return links. Bachs refuses `localhost`. Defaults to `CLIENT_URL`. |
| `PAYMENT_JOBS`           | `off` stops the in-process hourly/daily jobs.                                                            |

## Receiving webhooks locally

1. Install the CLI with `npm i -g @bachs/cli`. On Windows, if `bachs` fails with
   `spawnSync UNKNOWN`, run the binary directly:
   `%APPDATA%\npm\node_modules\@bachs\cli\node_modules\@bachs\cli-win32-x64\bin\bachs.exe`.
2. Sign in to the sandbox with `bachs login --sandbox`, then approve the pairing
   code in the dashboard.
3. Run `npm run dev` (port 5000).
4. Start forwarding:
   ```
   bachs listen --forward-to localhost:5000/api/webhooks/bachs --all
   ```
   Put the `whsec_…` secret it prints in `.env` as `BACHS_WEBHOOK_SECRET`. The
   dev server reloads on its own.
5. Check the setup with `bachs trigger checkout.completed`. The listen window
   should show `200`. A sample event isn't one of our payments, so the stored
   `WebhookEvent` shows `rejected: unknown payment`, which is expected. A `401`
   means the secret is wrong.

For a deployed server, create the endpoint in the Bachs dashboard with the URL
`https://<api host>/api/webhooks/bachs` and `event_source: "all"`, so Connect
events from landlords' accounts (payouts, destinations, capabilities) arrive
as well as platform events.

## One sandbox payment, end to end

You'll need:

- MongoDB running;
- `.env` with a sandbox key;
- `npm run dev` and `bachs listen` both running;
- `PAYMENTS_RETURN_URL` set to a public URL, such as a tunnel to the frontend.

Steps:

1. In the app, register a landlord named **Test Bank Account Success**. That's
   the name the sandbox bank returns for its test account, so the name check
   passes.
2. Set up the payout account:
   ```
   npm run payments:sandbox -- setup <landlord email>
   ```
   Open the link and add bank **033** (United Bank for Africa), account
   **0000000000**.
3. Watch the listen window for `payout_destination.approved`, then check:
   ```
   npm run payments:sandbox -- status <landlord email>
   ```
   The status should be `awaiting_confirmation`. If it's `name_mismatch`,
   check the landlord's name.
4. Confirm the payout account:
   ```
   npm run payments:sandbox -- confirm <landlord email>
   ```
   It is now `verified`, with daily payouts.
5. Onboard a tenant, have both parties sign, and have the tenant sign in.
6. Pay:
   ```
   npm run payments:sandbox -- pay <tenant email> <leaseId> <YYYY-MM-DD>
   ```
   Open the checkout and check that it shows exactly the total printed, with no
   Bachs fee added. Pay by sandbox bank transfer. The script prints the result
   and the Bachs fee.
7. `transfer.created` follows. `payout.paid` arrives after the 16:00 UTC
   payout run and marks the payment `paid_out`.

## Jobs

- **Hourly:** re-checks payments pending for more than 30 minutes, and restores
  daily payouts for verified accounts past their hold. Run it once with
  `npm run payments:hourly`.
- **Daily** (05:00 UTC): compares the last 3 days' payments with their
  charges, and Bachs payouts with ours, then emails the admins about any
  difference. Run it once with `npm run payments:daily`.
