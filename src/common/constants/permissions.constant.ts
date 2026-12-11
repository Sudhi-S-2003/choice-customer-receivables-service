/**
 * Permission codes enforced by customer-receivables-service.
 * Codes are a subset of the master registry in auth-staff-service
 * (src/common/constants/permissions.constant.ts) and must never diverge from it.
 */

export const PERMISSIONS = {
  // Parked Kafka events (0.2.0 F8, N1): read with the settings' view, replayed or dismissed with their manage
  PARKED_EVENTS_VIEW: 'admin:settings:view',
  PARKED_EVENTS_MANAGE: 'admin:settings:manage',
  CUSTOMER_READ: 'customer:read',
  CUSTOMER_MANAGE: 'customer:manage',
  // Credit days, credit cycle and credit limit (release 0.1.0, S2; D-C2): PUT /customers/:id/credit-terms, and any change of them
  // through PATCH /customers/:id or the customer import. The supervisor holds it through *; not in billing's defaults
  CUSTOMER_CREDIT_TERMS_MANAGE: 'customer:credit_terms_manage',
  // A customer's minimum shelf life (release 0.1.0 A7, D-B7): billing and the supervisor by default
  CUSTOMER_SHELF_LIFE_MANAGE: 'customer:shelf_life_manage',
  CUSTOMER_LEDGER_VIEW: 'customer:ledger_view',
  // Assigning customers to a collection owner (PUT /customers/owner): its own code, not admin:rules:manage
  CUSTOMER_OWNER_ASSIGN: 'customer:owner_assign',
  // Customer groups (0.2.0 step 5-11, GROUPS.md section 3): make, rename, deactivate and fill them. The list and one group are also
  // open to customer:read, for the notice audience's picker. Supervisor only by default (auth-staff-service's master registry)
  CUSTOMER_GROUP_MANAGE: 'customer:group_manage',
  RECEIVABLES_COLLECT: 'receivables:collect',
  CASH_DESK_RECONCILE: 'cash_desk:reconcile',
  CASH_DESK_CLOSE: 'cash_desk:close',
  ORDER_CREATE: 'order:create',
  ORDER_COUNTER_SALE: 'order:counter_sale',
  ADMIN_USERS_MANAGE: 'admin:users:manage',
  SETTINGS_MANAGE: 'admin:settings:manage',
  SETTINGS_VIEW: 'admin:settings:view', // The MD's read of the supervisor's screens
  PRICING_VIEW: 'pricing:view',
  CUSTOMER_PRICING_MANAGE: 'customer:pricing_manage',
  OFFICE_CASH_VIEW: 'office_cash:view',
  OFFICE_CASH_MD_PAYOUT: 'office_cash:md_payout',
  OFFICE_CASH_CONTRA: 'office_cash:contra',
  OFFICE_CASH_REVERSE: 'office_cash:reverse',
  PETTY_CASH_RAISE: 'petty_cash:raise',
  PETTY_CASH_APPROVE: 'petty_cash:approve',
  CASH_LISTS_MANAGE: 'cash_lists:manage',
  CREDIT_NOTE_RAISE: 'customer:credit_note_raise',
  CREDIT_NOTE_VIEW: 'customer:credit_note_view',
  CREDIT_NOTE_APPROVE: 'customer:credit_note_approve',
  CREDIT_NOTE_SET_OFF: 'customer:credit_note_set_off',
  CREDIT_NOTE_REVERSE: 'customer:credit_note_reverse',
  // 0.2.0 piece 13a: a receipt's undo (POST /receivables/receipts/:id/reverse) and its Tally request's withdraw. Supervisor only: no
  // role but the ADMIN wildcard holds it (auth-staff-service's master registry)
  RECEIPT_REVERSE: 'receivables:receipt_reverse',
  // Service tokens only: tally-sync-service reports a ledger group move that reached Tally. No staff role holds it
  CUSTOMER_TALLY_GROUP_SYNC: 'customer:tally_group_sync',
  // The supervisor's Tally console. Stage 3 owner routes (tally-bring-in-contract.md): tally-sync-service forwards the
  // supervisor's own token
  TALLY_MANAGE: 'tally:manage',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

/** Whether the token holds a permission, the supervisor's * included: PermissionsGuard's rule, for a check inside a route. */
export function holdsPermission(user: { permissions?: string[] } | null | undefined, permission: PermissionCode): boolean {
  const held = user?.permissions ?? [];
  return held.includes('*') || held.includes('*.*') || held.includes(permission);
}
