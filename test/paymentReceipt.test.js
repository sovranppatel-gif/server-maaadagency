import test from "node:test";
import assert from "node:assert/strict";
import { amountInWordsINR } from "../src/services/paymentReceiptPdf.service.js";
import { getPaymentReceiptStatus } from "../src/services/paymentReceiptStatus.service.js";

test("receipt amount in words uses Indian digit grouping and includes paise", () => {
  assert.equal(amountInWordsINR(0), "Indian Rupees zero rupees only");
  assert.equal(amountInWordsINR(123456789), "Indian Rupees twelve lakh thirty four thousand five hundred sixty seven rupees and eighty nine paise only");
});

test("receipt status only counts verified reversals for its payment transaction", () => {
  const receipt = { amountPaise: 10000, paymentTransactionId: "payment-1" };
  const transactions = [
    { entryType: "REVERSAL", verificationStatus: "PENDING", reversalOfTransactionId: "payment-1", amountPaise: 10000 },
    { entryType: "REVERSAL", verificationStatus: "VERIFIED", reversalOfTransactionId: "payment-2", amountPaise: 10000 },
  ];

  assert.deepEqual(getPaymentReceiptStatus(receipt, transactions), {
    status: "ISSUED",
    reversedAmountPaise: 0,
  });
});

test("receipt status distinguishes partial and full verified reversals", () => {
  const receipt = { amountPaise: 10000, paymentTransactionId: "payment-1" };
  const reversal = {
    entryType: "REVERSAL",
    verificationStatus: "VERIFIED",
    reversalOfTransactionId: "payment-1",
    amountPaise: 2500,
  };

  assert.deepEqual(getPaymentReceiptStatus(receipt, [reversal]), {
    status: "PARTIALLY_REVERSED",
    reversedAmountPaise: 2500,
  });
  assert.deepEqual(getPaymentReceiptStatus(receipt, [reversal, { ...reversal, amountPaise: 7500 }]), {
    status: "REVERSED",
    reversedAmountPaise: 10000,
  });
});
