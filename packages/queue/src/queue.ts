import { getPayment, sendPayment } from "./rpc.js";
import type { PaymentResult, QueueConfig } from "./types.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ACK-aware payment queue for a single Fiber channel.
 *
 * Sends exactly one payment at a time and waits for it to reach a terminal
 * status (Success/Failed) via polling `get_payment` before sending the next.
 * Sending payments back-to-back without waiting causes real TLC collisions
 * and can force-close the channel (confirmed against a live node) - so
 * `enqueue` calls are chained through `tail` to guarantee serialization even
 * if callers fire them concurrently.
 */
export class PaymentQueue {
  private readonly config: QueueConfig;
  private tail: Promise<void> = Promise.resolve();

  constructor(config: QueueConfig) {
    this.config = config;
  }

  enqueue(invoice: string): Promise<PaymentResult> {
    const result = this.tail.then(() => this.sendAndAwaitTerminal(invoice));
    // Swallow rejection on the chain itself so one failed payment doesn't
    // permanently break the queue for subsequent enqueue() calls; the
    // caller's own promise (`result`) still rejects/resolves normally.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async sendAndAwaitTerminal(invoice: string): Promise<PaymentResult> {
    const { nodeUrl, pollIntervalMs, maxWaitTimeoutMs } = this.config;

    const sent = await sendPayment(nodeUrl, invoice);
    const deadline = Date.now() + maxWaitTimeoutMs;

    while (Date.now() < deadline) {
      const payment = await getPayment(nodeUrl, sent.payment_hash);
      if (payment.status === "Success") {
        return { invoice, status: "Success", paymentHash: sent.payment_hash };
      }
      if (payment.status === "Failed") {
        return {
          invoice,
          status: "Failed",
          paymentHash: sent.payment_hash,
          error: payment.failed_error ?? undefined,
        };
      }
      await sleep(pollIntervalMs);
    }

    return {
      invoice,
      status: "Failed",
      paymentHash: sent.payment_hash,
      error: `Timed out after ${maxWaitTimeoutMs}ms waiting for a terminal payment status`,
    };
  }
}
