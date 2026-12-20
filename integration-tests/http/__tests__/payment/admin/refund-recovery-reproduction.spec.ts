/**
 * Reproduction: refund recovery can record an earlier refund's order
 * transaction with a later refund's amount.
 *
 * Written in the native style of
 * integration-tests/http/__tests__/payment/admin/payment.spec.ts, including
 * its own failure-injection pattern for a half-written refund
 * (jest.spyOn(orderModule, "addOrderTransactions").mockRejectedValueOnce).
 *
 * Expected on the unmodified Medusa code at the pinned commit: the three
 * control tests pass; the four accounting tests fail on accounting
 * assertions (a persisted order transaction carries the later refund's
 * amount instead of its own refund's amount). No production code is
 * touched by these tests.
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

    const transactionsByRefundKey = async () => {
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
      return byKey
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

    describe("refund recovery preserves each refund's own amount", () => {
      it("records each refund's own amount when nothing is interrupted (control)", async () => {
        await capture()
        await refund(25, "refund-a")
        await refund(10, "refund-b")

        expect(await transactionsByRefundKey()).toEqual({
          "refund-a": -25,
          "refund-b": -10,
        })
      })

      it("records the earlier refund's own amount when a distinct later refund completes its bookkeeping", async () => {
        await capture()

        // Refund A succeeds at the provider, then the order bookkeeping
        // fails: the refund is issued but the order has no transaction for A.
        failNextTransactionWrite()
        const failed = await refund(25, "refund-a")
        expect(failed.status).toEqual(500)
        jest.restoreAllMocks()

        expect(await transactionsByRefundKey()).toEqual({ "refund-a": null })

        // A distinct later refund runs. Its run also finishes A's missing
        // bookkeeping — and must use A's amount, not its own.
        const resB = await refund(10, "refund-b")
        expect(resB.status).toEqual(200)

        expect(await transactionsByRefundKey()).toEqual({
          "refund-a": -25,
          "refund-b": -10,
        })
      })

      it("does not let the error direction depend on which refund is larger (reversed control)", async () => {
        await capture()

        failNextTransactionWrite()
        await refund(10, "refund-a")
        jest.restoreAllMocks()

        await refund(25, "refund-b")

        expect(await transactionsByRefundKey()).toEqual({
          "refund-a": -10,
          "refund-b": -25,
        })
      })

      it("records correct amounts for equal refunds (concealment control)", async () => {
        await capture()

        failNextTransactionWrite()
        await refund(25, "refund-a")
        jest.restoreAllMocks()

        await refund(25, "refund-b")

        expect(await transactionsByRefundKey()).toEqual({
          "refund-a": -25,
          "refund-b": -25,
        })
      })

      it("preserves each refund's correct transaction amount after subsequent replays", async () => {
        await capture()

        failNextTransactionWrite()
        await refund(25, "refund-a")
        jest.restoreAllMocks()
        await refund(10, "refund-b")

        // Replaying either refund afterwards must not silently keep a
        // transaction whose amount disagrees with its refund record.
        await refund(25, "refund-a")
        await refund(10, "refund-b")

        expect(await transactionsByRefundKey()).toEqual({
          "refund-a": -25,
          "refund-b": -10,
        })
      })

      it("keeps individual amounts correct when two refunds are recovered by a third, even if the total agrees", async () => {
        await capture()

        failNextTransactionWrite()
        await refund(10, "refund-a")
        jest.restoreAllMocks()

        failNextTransactionWrite()
        await refund(30, "refund-b")
        jest.restoreAllMocks()

        await refund(20, "refund-c")

        // The recorded total is -60 either way; only the per-refund
        // association distinguishes correct from incorrect.
        expect(await transactionsByRefundKey()).toEqual({
          "refund-a": -10,
          "refund-b": -30,
          "refund-c": -20,
        })
      })

      it("still enforces the remaining refundable amount from the refund records after a recovery (control)", async () => {
        await capture()

        failNextTransactionWrite()
        await refund(25, "refund-a")
        jest.restoreAllMocks()
        await refund(10, "refund-b")

        // 100 captured - 35 refunded at the provider = 65 refundable,
        // regardless of what the order transactions say.
        const tooMuch = await refund(66, "refund-c")
        expect(tooMuch.status).toEqual(400)

        const exact = await refund(65, "refund-c")
        expect(exact.status).toEqual(200)

        const byKey = await transactionsByRefundKey()
        expect(byKey["refund-c"]).toEqual(-65)
      })
    })
  },
})
