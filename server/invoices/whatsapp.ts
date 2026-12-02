/**
 * WhatsApp Invoice Delivery Module
 *
 * Send invoices via WhatsApp with PDF attachment (with safe text fallback)
 */

import { Invoice } from '../../drizzle/schema';
import { generateInvoicePDF } from './generator';
import { sendMerchantWhatsApp } from '../channels/whatsapp/service';
import {
  createInvoice,
  getInvoiceById,
  getMerchantById,
  getOrderById,
  updateInvoice,
} from '../db';

/**
 * Send invoice via WhatsApp
 */
export async function sendInvoiceViaWhatsApp(
  invoiceId: number,
  customerPhone: string
): Promise<{ success: boolean; error?: string }> {
  try {
    console.log(`[Invoice WhatsApp] Sending invoice ${invoiceId} to ${customerPhone}...`);

    // Get invoice from database
    const invoice = await getInvoiceById(invoiceId);

    if (!invoice) {
      return {
        success: false,
        error: 'Invoice not found',
      };
    }

    // Generate PDF if not already generated
    let pdfUrl = invoice.pdfUrl;

    if (!pdfUrl) {
      console.log(`[Invoice WhatsApp] Generating PDF for invoice ${invoiceId}...`);
      const pdfResult = await generateInvoicePDF(invoice);

      if (pdfResult) {
        pdfUrl = pdfResult.pdfUrl;

        // Update invoice with PDF URL
        await updateInvoice(invoiceId, {
          pdfPath: pdfResult.pdfPath,
          pdfUrl: pdfResult.pdfUrl,
        });
      }
    }

    // Get merchant info
    const merchant = await getMerchantById(invoice.merchantId);

    if (!merchant) {
      return {
        success: false,
        error: 'Merchant not found',
      };
    }

    const introMessage = generateInvoiceMessage(invoice, merchant.businessName);
    const safeFileName = `${invoice.invoiceNumber || `invoice-${invoice.id}`}`.replace(/[^a-zA-Z0-9._-]/g, '_') + '.pdf';

    let delivered = false;
    let deliveryError: string | undefined;

    if (pdfUrl) {
      const docResult = await sendMerchantWhatsApp({
        merchantId: invoice.merchantId,
        to: customerPhone,
        kind: 'document',
        mediaUrl: pdfUrl,
        fileName: safeFileName,
        text: introMessage.slice(0, 1024),
        idempotencyKey: `invoice_delivery:${invoice.merchantId}:${invoice.id}:doc`,
      });
      delivered = docResult.accepted;
      deliveryError = docResult.errorCode;
    }

    if (!delivered) {
      const fallbackText = pdfUrl
        ? `${introMessage}\n\n📄 يمكنك تحميل الفاتورة من الرابط التالي:\n${pdfUrl}`
        : introMessage;
      const textResult = await sendMerchantWhatsApp({
        merchantId: invoice.merchantId,
        to: customerPhone,
        kind: 'text',
        text: fallbackText.slice(0, 4096),
        idempotencyKey: `invoice_delivery:${invoice.merchantId}:${invoice.id}:text`,
      });
      delivered = textResult.accepted;
      deliveryError = textResult.errorCode || deliveryError;
    }

    if (!delivered) {
      return {
        success: false,
        error: deliveryError || 'Failed to send invoice',
      };
    }

    // Update invoice status to 'sent' if it was 'draft'
    if (invoice.status === 'draft') {
      await updateInvoice(invoiceId, {
        status: 'sent',
      });
    }

    console.log(`[Invoice WhatsApp] Invoice ${invoiceId} sent successfully to ${customerPhone}`);

    return {
      success: true,
    };
  } catch (error: any) {
    console.error('[Invoice WhatsApp] Error sending invoice:', error.message);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * Generate invoice message text
 */
function generateInvoiceMessage(invoice: Invoice, businessName: string): string {
  const amount = (invoice.amount / 100).toFixed(2);
  const currency = invoice.currency.toUpperCase();

  let message = `📄 *فاتورة من ${businessName}*\n\n`;
  message += `رقم الفاتورة: ${invoice.invoiceNumber}\n`;
  message += `المبلغ: ${amount} ${currency}\n`;
  message += `الحالة: ${getStatusArabic(invoice.status)}\n\n`;

  if (invoice.status === 'paid') {
    message += `✅ تم الدفع بنجاح\n`;
    message += `شكراً لتعاملكم معنا! 🙏`;
  } else if (invoice.status === 'sent') {
    message += `⏳ في انتظار الدفع\n`;
    message += `يرجى مراجعة الفاتورة المرفقة`;
  }

  return message;
}

/**
 * Get status in Arabic
 */
function getStatusArabic(status: string): string {
  const statusMap: Record<string, string> = {
    draft: 'مسودة',
    sent: 'مرسلة',
    paid: 'مدفوعة',
    cancelled: 'ملغاة',
  };
  return statusMap[status] || status;
}

/**
 * Send invoice automatically after order completion
 */
export async function sendOrderInvoice(
  orderId: number
): Promise<{ success: boolean; error?: string }> {
  try {
    console.log(`[Invoice WhatsApp] Sending invoice for order ${orderId}...`);

    // Get order
    const order = await getOrderById(orderId);

    if (!order) {
      return {
        success: false,
        error: 'Order not found',
      };
    }

    // Create new invoice for the order
    const invoice = await createInvoice({
      merchantId: order.merchantId,
      paymentId: orderId, // Using orderId as placeholder
      invoiceNumber: `INV-${Date.now()}-${orderId}`,
      amount: Math.round(order.totalAmount * 100), // Convert to cents
      currency: 'SAR',
      status: 'draft',
    });

    if (!invoice) {
      return {
        success: false,
        error: 'Failed to create invoice',
      };
    }

    // Send invoice via WhatsApp
    return await sendInvoiceViaWhatsApp(invoice.id, order.customerPhone);
  } catch (error: any) {
    console.error('[Invoice WhatsApp] Error sending order invoice:', error.message);
    return {
      success: false,
      error: error.message,
    };
  }
}
