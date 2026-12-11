import { Prisma } from '@prisma/client';

/**
 * The customer as a receipt or a credit note was made for them (0.2.0 C2): frozen on the document, so a print shows the name,
 * GSTIN and address the document was issued to, as an invoice does, never what the customer master says today.
 */
const SNAPSHOT_SELECT = { code: true, name: true, gstin: true, phone: true, address: true, area: true, pincode: true, stateCode: true } as const;

export async function customerSnapshot(tx: Prisma.TransactionClient, customerId: string): Promise<Prisma.InputJsonValue> {
  const customer = await tx.customer.findUnique({ where: { id: customerId }, select: SNAPSHOT_SELECT });
  return (customer ?? {}) as Prisma.InputJsonValue;
}

/** The customer a document shows: what it froze, over the live row (for a field it did not freeze). */
export function frozenCustomer<T extends object>(live: T | null | undefined, snapshot: Prisma.JsonValue | null | undefined): T {
  const frozen = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? (snapshot as Record<string, unknown>) : {};
  return { ...(live ?? {}), ...Object.fromEntries(Object.entries(frozen).filter(([k]) => !live || k in live)) } as T;
}
