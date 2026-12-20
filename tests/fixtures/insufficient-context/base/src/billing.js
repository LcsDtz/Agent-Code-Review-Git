import { invoiceClient } from '@company/invoicing';

export async function sendInvoice(order) {
  return invoiceClient.send({ orderId: order.id, amount: order.total });
}
