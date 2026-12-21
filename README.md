# medusa-refund-recovery-reproduction

Reproducible integration tests demonstrating refund transaction
misattribution during interrupted payment workflow recovery in Medusa.

Author: Arjun Garg · License: MIT (see [LICENSE](./LICENSE))

## What this demonstrates

When a refund succeeds at the payment provider and its refund record is
persisted, but the run is interrupted before the corresponding order
transaction is recorded, a later, distinct refund run completes the
missing bookkeeping. In that recovery path, the order transaction
recorded for the earlier refund carries the **later refund's amount**
instead of the earlier refund's own persisted amount.

In these experiments, no incorrect money movement was observed: the
refunds issued through the payment provider used each refund's own
stored amount, and the payment collection's `refunded_amount` —
computed from the refund records — stayed correct throughout. The
experiments use Medusa's built-in system provider
(`pp_system_default`), a synthetic provider; live payment processing
was outside the scope of this reproduction. What is wrong is the
per-refund attribution in the order transaction history, and
everything derived from it (including the order summary's
`refunded_total`). Because existing transactions are recognised by
identity (order + reference + reference ID) without comparing amounts,
later runs have no mechanism to detect a wrongly recorded amount —
and in these experiments, subsequent successful retries and replays
did not repair one.

The strongest case is the three-refund experiment in the test suite:
two refunds are interrupted, a third completes, and every recorded
transaction carries the third refund's amount. The aggregate
order-transaction total is then **exactly correct** while two of the
three individual amounts are wrong — aggregate reconciliation cannot
detect the misattribution; only a per-refund comparison against the
refund records does.

## The tests

One file, in Medusa's own HTTP integration-test style:

```
integration-tests/http/__tests__/payment/admin/refund-recovery-reproduction.spec.ts
```

It contains seven tests: three controls that pass on the unmodified
code, and four accounting tests that fail on the unmodified code —
each failure is a per-refund amount assertion.

The interrupted state is produced with the same failure-injection
pattern Medusa's own payment test suite uses for a half-written
refund: a one-shot failure of the order module's
`addOrderTransactions`, armed immediately before the refund's admin
API call. The refund then executes for real — provider refund and
refund record persist — the order-transaction step throws, the
workflow fails, and the engine runs its normal compensation. **No
database row is created, edited, or deleted directly at any point.**

### Expected vs. observed (unmodified code, pinned commit)

All amounts USD, on a captured payment of 100.00.

| Case | Expected transactions | Observed transactions |
| --- | --- | --- |
| Control: refunds 25, then 10, nothing interrupted | −25, −10 (total −35) | −25, −10 (total −35) ✓ |
| Refund 25 interrupted, then refund 10 completes | −25, −10 (total −35) | **−10, −10 (total −20)** |
| Reversed: refund 10 interrupted, then refund 25 | −10, −25 (total −35) | **−25, −25 (total −50)** |
| Equal amounts: 25 interrupted, then 25 | −25, −25 (total −50) | −25, −25 (total −50) — defect concealed |
| Replay after the interrupted-then-recovered sequence | −25, −10 (total −35) | **−10, −10 (total −20)** — replays change nothing |
| Three refunds: 10 and 30 interrupted, then 20 completes | −10, −30, −20 (total −60) | **−20, −20, −20 (total −60)** — total correct, two lines wrong |
| Remaining-refundable guard after recovery (control) | 66 rejected, exactly 65 accepted | 66 rejected, exactly 65 accepted ✓ |

In the interrupted two-refund case the payment collection's
`refunded_amount` is 35 (correct) while the order summary's
`refunded_total` is 20 and its `pending_difference` is +10. In the
three-refund case the collection and the summary's `refunded_total`
are both 60 (correct in aggregate) and `pending_difference` is +40 —
the one figure that betrays the state. Cent-level amounts diverge by
exactly 0.01 in the affected line (30.01 interrupted, then 30.00).
Retrying the interrupted refund itself, with its original idempotency
key and amount, *before* the later refund runs records the correct
amount: same-operation retry is safe. The defect requires a distinct
later refund to be the first to record the earlier refund's
transaction.

Expected result of running the suite against the unmodified pinned
code: **3 tests pass, 4 tests fail**, and every failure is a
deep-equality mismatch on the per-refund transaction amounts above.

## Environment

Verified with:

| Component | Version |
| --- | --- |
| medusajs/medusa | commit `2f8579b67864da49ca9d0e5fbaf3510b5ce01315` (the `develop` HEAD / v2.25.0 line) |
| Node.js | v24.22.1 (any Node ≥ 20 supported by Medusa v2 should work) |
| Package manager | Yarn 4.18.1 (pinned by the Medusa repository) |
| PostgreSQL | 16.16 |
| Workflow engine | Medusa's default in-memory workflow engine, as configured in the integration-test app |
| Payment provider | `pp_system_default` (Medusa's built-in system provider) |
| Fixtures | Synthetic orders only (upstream `createOrderSeeder`), USD |

Redis is not required: the test app uses the in-memory workflow
engine. The test runner creates and restores disposable per-test
databases from a template, so the PostgreSQL instance is only a
scratch server.

## Reproduction

1. Clone Medusa and check out the pinned commit:

   ```bash
   git clone https://github.com/medusajs/medusa.git
   cd medusa
   git checkout 2f8579b67864da49ca9d0e5fbaf3510b5ce01315
   ```

2. Start PostgreSQL 16 and make sure the credentials in
   `integration-tests/.env.test` (`DB_HOST`, `DB_USERNAME`,
   `DB_PASSWORD`) match a role that can create databases — or export
   `DB_PASSWORD` in your shell to override it.

3. Install dependencies (from the Medusa repository root):

   ```bash
   yarn install
   ```

4. Build the packages the HTTP integration tests need:

   ```bash
   yarn turbo build --filter="integration-tests-http^..." --filter="!@medusajs/dashboard"
   yarn workspace integration-tests-http build
   ```

   A full `yarn build` also works; it additionally builds the admin
   dashboard, which these tests do not use (the test app disables the
   admin). On memory-constrained machines, add `--concurrency=2` to
   the turbo command.

5. Copy the test file from this repository into the Medusa checkout,
   at the same path it has here:

   ```bash
   cp integration-tests/http/__tests__/payment/admin/refund-recovery-reproduction.spec.ts \
      /path/to/medusa/integration-tests/http/__tests__/payment/admin/
   ```

   (Run this from the root of this reproduction repository, adjusting
   the destination path to your checkout.)

6. Run the suite:

   ```bash
   cd /path/to/medusa/integration-tests/http
   yarn jest __tests__/payment/admin/refund-recovery-reproduction.spec.ts --runInBand --forceExit
   ```

   On memory-constrained machines, set
   `NODE_OPTIONS=--max-old-space-size=3072` first.

7. Expected outcome: **3 passed, 4 failed**. The four failures are the
   reproduction — each one shows a recorded order transaction carrying
   the later refund's amount where the test asserts the refund's own
   amount. The three passing tests are the controls (uninterrupted
   refunds, equal amounts, and the remaining-refundable guard).

## Second suite: the missing credit line after recovery

A second test file covers a distinct residual that remains after the
transaction-amount defect above is fixed:

```
integration-tests/http/__tests__/payment/admin/refund-credit-line-recovery-reproduction.spec.ts
```

Upstream PR
[#18438](https://github.com/medusajs/medusa/pull/18438) fixes the
transaction side of the first suite: a recovered refund's order
transaction is now recorded at the recovered refund's own amount, and
all seven tests in the first suite pass against it. The PR does not
restore the other piece of bookkeeping the interrupted run had already
produced and then lost: the refund's **order credit line**.

The credit line is created during the original refund run and removed
by workflow compensation when the order-transaction step fails. No
later step recreates it. So after a later refund recovers the
interrupted refund's transaction, every transaction amount and the
payment collection's `refunded_amount` are correct, but the order
summary's `pending_difference` keeps a residual equal to the missing
credit line.

### The two cases

Both tests assert the same end state — the one the uninterrupted
control produces — on a captured payment of 100.00 USD, with refunds
of 25 (`refund-a`) and then 10 (`refund-b`): transactions −25 and
−10, credit lines [10, 25], collection `refunded_amount` 35, summary
`refunded_total` 35, `pending_difference` 0.

| Case | Tree | Observed end state |
| --- | --- | --- |
| Control: refunds 25, then 10, nothing interrupted | develop (pinned commit) and PR #18438 head | Matches the expected end state exactly ✓ |
| Refund 25 interrupted, then refund 10 recovers it | PR #18438 head (`091fa3406e5c62a089bdfd32aed0018ccc2517f9`) | Transactions −25, −10 ✓; collection 35 ✓; `refunded_total` 35 ✓; **credit lines [10] — the 25 line is missing; `pending_difference` +25** |
| Refund 25 interrupted, then refund 10 recovers it | develop (pinned commit) | Transactions −10, −10; `refunded_total` 20; **credit lines [10]; `pending_difference` +10** (the transaction defect and the missing credit line together) |

Expected result: the control passes on both trees; the interrupted
case fails on both trees — on the PR head it fails **only** on the
credit-line and `pending_difference` assertions, which isolates the
residual this suite is about.

In the wider schedule set behind this reproduction, the same residual
appears as +40 in a three-refund case (refunds of 10 and 30
interrupted, then 20 completes). One nuance: when an order edit has
reduced the order total so that the interrupted refund's credit line
would legitimately have been 0 (full absorption), the current
behaviour already matches the uninterrupted outcome exactly — the gap
is specifically the unrestored positive amounts. In the reproduction,
subsequent successful retries and replays did not restore the missing
credit lines.

### Why the amount cannot simply be recomputed

The correct credit-line amount for the interrupted refund depends on
the order summary's `pending_difference` at the moment the original
run executed, and that value is not retained in any active record.
Two executed histories make this concrete. They differ only in
whether an order edit (order total 100 → 90) happened *before* or
*after* the interrupted refund of 25:

- Edit after the interruption: the original run computed its credit
  line while `pending_difference` was 0, so the correct line is 25.
- Edit before the interruption: the original run computed its credit
  line under absorption, so the correct line is 15.

At recovery time the two histories have reached **identical persisted
state** — the same refunds, transactions, active credit lines, payment
collection and order summary — while the correct credit lines differ
(25 vs 15). No calculation from the state that survives can therefore
always restore the original outcome; the amount the original run
computed has to be preserved, or the original run completed, for the
restoration to be exact in every case.

### Reproduction

Follow steps 1–4 of the main reproduction above for the tree you want
to test — the pinned commit for develop, or the PR #18438 head:

```bash
git fetch origin pull/18438/head
git checkout 091fa3406e5c62a089bdfd32aed0018ccc2517f9
```

(If you switch an existing checkout between the two trees, rebuild
before running: the integration tests execute the built packages, e.g.
`yarn workspace @medusajs/core-flows build`.)

Then copy this suite's file into the checkout at the same path it has
here, and run it:

```bash
cp integration-tests/http/__tests__/payment/admin/refund-credit-line-recovery-reproduction.spec.ts \
   /path/to/medusa/integration-tests/http/__tests__/payment/admin/
cd /path/to/medusa/integration-tests/http
yarn jest __tests__/payment/admin/refund-credit-line-recovery-reproduction.spec.ts --runInBand --forceExit
```

Expected outcome: **1 passed, 1 failed** on both trees, with the
failure shapes tabulated above.

## Upstream attribution

These tests exercise [medusajs/medusa](https://github.com/medusajs/medusa)
(MIT License, © MedusaJS), at commit
`2f8579b67864da49ca9d0e5fbaf3510b5ce01315`. They are written against
Medusa's own integration-test infrastructure (`@medusajs/test-utils`,
the upstream order fixture, and the failure-injection pattern used by
Medusa's own payment test suite) and are intended to be run inside a
Medusa checkout, as described above. This repository contains no Medusa
source code and no fix — only the reproduction tests, this document,
and package metadata.

## License

MIT — see [LICENSE](./LICENSE). Copyright (c) 2026 Arjun Garg.
