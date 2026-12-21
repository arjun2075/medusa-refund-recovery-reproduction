/**
 * Refund credit-line recovery reproduction.
 *
 * Companion to refund-recovery-reproduction.spec.ts. That suite covers
 * the per-refund order transaction amounts recorded when a later refund
 * run recovers an earlier interrupted refund; upstream PR #18438 fixes
 * that side (the seven tests there pass against it).
 *
 * This suite covers the remaining piece of the interrupted refund's
 * bookkeeping: its order credit line. The credit line is created during
 * the original run and removed by workflow compensation when the
 * transaction step fails, and no later step recreates it. After
 * recovery, every transaction amount and the payment collection's
 * refunded_amount are correct, but the order summary's
 * pending_difference keeps a residual equal to the missing credit line.
 *
 * Both tests assert the same end state — the one the uninterrupted
 * control produces. Against PR #18438 the control passes and the
 * interrupted test fails on the credit-line and pending_difference
 * assertions only. Failure injection uses the upstream pattern from
 * payment.spec.ts (jest.spyOn(orderModule, "addOrderTransactions")
 * .mockRejectedValueOnce). No database row is created, edited, or
 * deleted directly at any point.
 */
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/utils"
import {
  adminHeaders,
  createAdminUser,
} from "../../../../helpers/create-admin-user"
import { createOrderSeeder } from "../../fixtures/order"

jest.setTimeout(600000)

medusaIntegrationTestRunner({
  testSuite: ({ dbConnection, getContainer, api }) => {
    let container: any
    let order: any

    const payment = () => order.payment_collections[0].payments[0]

    const capture = async () => {
      const res = await api.post(
        `/admin/payments/${payment().id}/capture`,
        undefined,
        adminHeaders
      )
      expect(res.status).toEqual(200)
    }

    const refund = async (amount: number, key: string) =>
      api
        .post(
          `/admin/payments/${payment().id}/refund`,
          { amount, idempotency_key: key },
          adminHeaders
        )
        .catch((e: any) => e.response ?? e)

    const failNextTransactionWrite = () => {
      const orderModule = container.resolve(Modules.ORDER)
      return jest
        .spyOn(orderModule, "addOrderTransactions")
        .mockRejectedValueOnce(new Error("order bookkeeping failed"))
    }

    const endState = async () => {
      const paymentModule = container.resolve(Modules.PAYMENT)
      const orderModule = container.resolve(Modules.ORDER)
      const refunds = await paymentModule.listRefunds({
        payment_id: payment().id,
      })
      const transactions = await orderModule.listOrderTransactions({
        order_id: order.id,
        reference: "refund",
      })
      const byKey: Record<string, number | null> = {}
      for (const r of refunds) {
        const tx = transactions.find((t: any) => t.reference_id === r.id)
        byKey[r.idempotency_key] = tx ? Number(tx.amount) : null
      }
      const collection = await paymentModule.retrievePaymentCollection(
        order.payment_collections[0].id,
        { select: ["id", "refunded_amount"] }
      )
      const orderDto = (
        await api.get(`/admin/orders/${order.id}`, adminHeaders)
      ).data.order
      return {
        transactionsByRefundKey: byKey,
        creditLineAmounts: (orderDto.credit_lines ?? [])
          .map((cl: any) => Number(cl.amount))
          .sort((a: number, b: number) => a - b),
        collectionRefundedAmount: Number(collection.refunded_amount),
        summaryRefundedTotal: Number(orderDto.summary.refunded_total),
        summaryPendingDifference: Number(
          orderDto.summary.pending_difference
        ),
      }
    }

    const expectedEndState = {
      transactionsByRefundKey: { "refund-a": -25, "refund-b": -10 },
      creditLineAmounts: [10, 25],
      collectionRefundedAmount: 35,
      summaryRefundedTotal: 35,
      summaryPendingDifference: 0,
    }

    beforeAll(async () => {
      container = getContainer()
      await createAdminUser(dbConnection, adminHeaders, container)

      const inventoryItemOverride = (
        await api.post(
          `/admin/inventory-items`,
          { sku: "test-variant", requires_shipping: false },
          adminHeaders
        )
      ).data.inventory_item

      const seeders = await createOrderSeeder({
        api,
        container,
        inventoryItemOverride,
        withoutShipping: true,
      })

      order = seeders.order
    })

    describe("refund recovery restores the interrupted refund's credit line", () => {
      it("uninterrupted refunds reach the fully restored end state (control)", async () => {
        await capture()
        await refund(25, "refund-a")
        await refund(10, "refund-b")

        expect(await endState()).toEqual(expectedEndState)
      })

      it("a later refund's recovery restores the interrupted refund's credit line as well as its transaction", async () => {
        await capture()
        const spy = failNextTransactionWrite()
        const failure = await refund(25, "refund-a")
        spy.mockRestore()
        expect(failure.status).toEqual(500)

        await refund(10, "refund-b")

        expect(await endState()).toEqual(expectedEndState)
      })
    })
  },
})
