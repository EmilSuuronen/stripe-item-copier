# stripe-catalog-copy

Copy a Stripe **live-mode** product catalog into a **target** Stripe environment (test mode / sandbox) via API.

## You are probably here because you made your products in live mode and actually want to run testing :)
## This script transfers all your products from a live mode url to a test mode url.

## What it transfers
- **Products** (including `marketing_features`)
- **Prices** (one-time, recurring, tiered, and custom unit amount where present)
- **Entitlements features** (if enabled on the account)
- **Product ↔ Entitlements feature attachments**

## Also nice!
- **Safe to rerun**: skips objects already copied using `metadata.source_*_id`
- **Idempotent creates**: uses deterministic Stripe idempotency keys to prevent duplicates on retries/reruns

## Setup
```bash
npm i stripe dotenv
```

## Run
```bash
node main.js
```