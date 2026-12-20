import { invoiceClient } from '@company/invoicing';

export async function sendInvoice(order) {
  return invoiceClient.send({ orderId: order.id, amount: order.total });
}

export async function resendInvoice(order, reason) {
  const result = await invoiceClient.resend(order.id, { reason });
  return result.status;
}
