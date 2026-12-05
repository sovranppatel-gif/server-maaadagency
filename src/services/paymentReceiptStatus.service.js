export function getPaymentReceiptStatus(receipt, transactions = []) {
  const reversedAmountPaise = transactions
    .filter((entry) =>
      entry.entryType === "REVERSAL" &&
      entry.verificationStatus === "VERIFIED" &&
      String(entry.reversalOfTransactionId || "") === String(receipt.paymentTransactionId)
    )
    .reduce((sum, entry) => sum + Number(entry.amountPaise || 0), 0);
  const status = reversedAmountPaise >= receipt.amountPaise
    ? "REVERSED"
    : reversedAmountPaise > 0
      ? "PARTIALLY_REVERSED"
      : "ISSUED";
  return { status, reversedAmountPaise };
}
