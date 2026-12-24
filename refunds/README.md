# Safe Refunds (Razorpay)

Your app or AI agent asks for a refund. It is created once, even after a crash, a lost reply or a repeated request.
One installation serves one business, with its own Razorpay account.

## Run it in test mode
    cp refunds/.env.example refunds/.env      # fill it in yourself
    npm install
    node --env-file=refunds/.env refunds/server.js

## Host a demo
[Deploy to Render](https://render.com/deploy?repo=https://github.com/moreshwarp/safe-refunds). It runs with `DEMO=yes`: a stand-in Razorpay, no real money. Find `ADMIN_KEY` under the service's Environment tab and open `https://YOUR-SERVICE.onrender.com/#key=ADMIN_KEY`.
The free plan sleeps when idle and forgets its data on restart.

## Connect your app
    curl -X POST http://localhost:4400/v1/refunds \
      -H "Authorization: Bearer $API_KEY" \
      -d '{"payment_id":"pay_XXXX","amount":50000,"reference":"order-1042"}'

    curl http://localhost:4400/v1/refunds/order-1042 -H "Authorization: Bearer $API_KEY"

`amount` is in paise. `reference` is your own id: the same id never makes a second refund.

States: `processing`, `needs_approval`, `sent_to_razorpay`, `declined`, `refused`, `needs_review`.

Approve or answer at `http://localhost:4400/#key=ADMIN_KEY`.

## Named approvers
Set `APPROVERS=asha:SECRET1,ravi:SECRET2`. Each person opens the screen with their own secret, and their name is recorded on every decision.

## Daily limit
`DAILY_LIMIT_PAISE` (default 5000000 = Rs 50,000) caps new refunds per India day. It assumes one running copy of the service.

## Webhooks
In Razorpay add `https://YOUR-HOST/webhooks/razorpay` for `refund.processed` and `refund.failed`, and set the same secret as `RAZORPAY_WEBHOOK_SECRET`.

## Reports
`GET /v1/refunds` (app key) lists recent refunds. With an approver key, `GET /v1/usage?month=2026-12` gives monthly counts to bill from, and `GET /v1/refunds.csv?month=2026-12` gives a spreadsheet file.

## Versions
- [v1](https://github.com/moreshwarp/safe-refunds/tree/a18f643): refunds once, with approval
- [v2](https://github.com/moreshwarp/safe-refunds/tree/45ae3ed): demo mode and hosting
- [v3](https://github.com/moreshwarp/safe-refunds/tree/6ce89c0): named approvers
- [v4](https://github.com/moreshwarp/safe-refunds/tree/ced1a9f): daily limit and webhooks
- [v5](https://github.com/moreshwarp/safe-refunds/tree/e77f9b8): history, usage counts, CSV

## Before real money
Put it behind HTTPS, use Postgres (`DATABASE_URL`) with backups, test with your own test account, and get a security review.
Live keys are refused unless `ALLOW_LIVE=yes`. Approvers have keys, not full logins with passwords,.
