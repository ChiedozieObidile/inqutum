import { generateInvoiceMemo } from '../utils/memo';
import { CreateInvoiceInput } from '../utils/validation';
import memoryStorage, { MemoryStorage } from '../storage/memory-storage';
import { calculateInvoiceExpiry } from '../domain/invoice-expiry';
import type { StoredInvoice } from '../storage/invoice-storage';
import { compareNewestFirst, isAfterCursor, type InvoiceCursor } from '../storage/invoice-cursor';
import type { InvoiceStats } from '../storage/invoice-stats';
import type { PayerInfo } from '../storage/invoice-storage';

export class InvoiceMemoryService {
  constructor(private readonly storage: MemoryStorage = memoryStorage) {}

  async createInvoice(input: CreateInvoiceInput): Promise<StoredInvoice> {
    if (!input.sellerPublicKey) {
      throw new Error('Seller public key is required');
    }

    const memo = generateInvoiceMemo();
    const expiresAt = calculateInvoiceExpiry(input.expiresInDays);

    const invoice = this.storage.createInvoice({
      sellerPublicKey: input.sellerPublicKey,
      sellerName: input.sellerName,
      sellerEmail: input.sellerEmail,
      amount: input.amount,
      assetCode: input.assetCode || 'XLM',
      assetIssuer: input.assetIssuer,
      memo,
      description: input.description,
      customerName: input.customerName,
      customerEmail: input.customerEmail,
      expiresAt,
    });

    console.log('✅ Invoice created:', invoice.id);
    return invoice;
  }

  async getInvoiceById(id: string): Promise<StoredInvoice | null> {
    const invoice = this.storage.getInvoiceById(id);
    return invoice ?? null;
  }

  async getInvoiceByMemo(memo: string): Promise<StoredInvoice | null> {
    const invoice = this.storage.getInvoiceByMemo(memo);
    return invoice ?? null;
  }

  async markAsPaid(
    invoiceId: string,
    txHash: string,
    payerPublicKey: string,
    payerInfo?: PayerInfo
  ): Promise<StoredInvoice> {
    const invoice = this.storage.markAsPaid(invoiceId, txHash, payerPublicKey, payerInfo);

    if (!invoice) {
      throw new Error('Invoice not found, expired, or already processed');
    }

    console.log('✅ Invoice marked as paid:', invoiceId);
    return invoice;
  }

  async getInvoicesBySeller(
    sellerPublicKey: string,
    status?: string,
    limit: number = 50,
    offset: number = 0,
    after?: InvoiceCursor
  ): Promise<StoredInvoice[]> {
    let invoices = this.storage.getAllInvoices(status ? { status } : undefined);

    if (sellerPublicKey) {
      invoices = invoices.filter((inv) => inv.sellerPublicKey === sellerPublicKey);
    }

    // Deterministic ordering (#536): When no status filter is applied (mixed-status lists),
    // group by status priority (PENDING > PAID > EXPIRED > CANCELLED) for consistent UX,
    // then by recency within each group. When status is filtered, sort only by time.
    invoices.sort((a, b) => {
      if (!status) {
        // Status priority order for mixed-status lists
        const statusPriority: Record<string, number> = {
          'PENDING': 1,
          'PAID': 2,
          'EXPIRED': 3,
          'CANCELLED': 4,
        };
        const priorityA = statusPriority[a.status] || 5;
        const priorityB = statusPriority[b.status] || 5;
        if (priorityA !== priorityB) {
          return priorityA - priorityB;
        }
      }
      // Within each status group (or when filtered), sort by recency
      return compareNewestFirst(a, b);
    });
    
    if (after) invoices = invoices.filter((inv) => isAfterCursor(inv, after));

    return invoices.slice(offset, offset + limit);
  }

  async cancelInvoice(invoiceId: string): Promise<StoredInvoice> {
    const invoice = this.storage.getInvoiceById(invoiceId);

    if (!invoice || invoice.status !== 'PENDING') {
      throw new Error('Invoice not found or already processed');
    }

    const updated = this.storage.updateInvoice(invoiceId, { status: 'CANCELLED' });
    if (!updated) {
      throw new Error('Invoice not found or already processed');
    }
    return updated;
  }

  async findOverduePendingInvoices(cutoff: Date, limit: number) {
    const overdue = this.storage.findOverduePending(cutoff);
    return { total: overdue.length, invoices: overdue.slice(0, limit) };
  }

  async markExpiredInvoices(now?: Date): Promise<number> {
    return this.storage.markExpiredInvoices(now);
  }

  async getInvoiceStats(sellerPublicKey: string): Promise<InvoiceStats[]> {
    return [this.storage.getStats(sellerPublicKey)];
  }
}

export default new InvoiceMemoryService();
