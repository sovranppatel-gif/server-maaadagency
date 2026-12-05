import test from "node:test";
import assert from "node:assert/strict";
import { buildVerifiedPaymentSnapshot } from "../src/services/finalBillPaymentSnapshot.service.js";

test("invoice snapshot nets verified reversals and credit notes, excluding pending payments", () => {
  const snapshot = buildVerifiedPaymentSnapshot({
    grandTotalPaise: 100000,
    creditNotes: [{ amountPaise: 5000 }],
    records: [{
      code: "PMT-DEMO",
      paymentMethod: "UPI",
      transactions: [
        { entryType: "PAYMENT", verificationStatus: "VERIFIED", amountPaise: 50000, paymentDate: new Date("2025-01-01"), referenceId: "PAY-1" },
        { entryType: "REVERSAL", verificationStatus: "VERIFIED", amountPaise: 10000, paymentDate: new Date("2025-01-02"), referenceId: "REV-1" },
        { entryType: "PAYMENT", verificationStatus: "PENDING_VERIFICATION", amountPaise: 20000, paymentDate: new Date("2025-01-03"), referenceId: "PENDING-1" },
      ],
    }],
  });

  assert.equal(snapshot.verifiedPaidPaise, 40000);
  assert.equal(snapshot.adjustedTotalPaise, 95000);
  assert.equal(snapshot.outstandingBalancePaise, 55000);
  assert.equal(snapshot.paymentStatusLabel, "PARTIALLY_PAID");
  assert.deepEqual(snapshot.references.map((reference) => reference.amountPaise), [50000, -10000]);
});
