/**
 * Permission codes enforced by customer-receivables-service.
 * Codes are a subset of the master registry in auth-staff-service
 * (src/common/constants/permissions.constant.ts) and must never diverge from it.
 */

export const PERMISSIONS = {
  CUSTOMER_READ: 'customer:read',
  CUSTOMER_MANAGE: 'customer:manage',
  CUSTOMER_LEDGER_VIEW: 'customer:ledger_view',
  RECEIVABLES_COLLECT: 'receivables:collect',
  CASH_DESK_RECONCILE: 'cash_desk:reconcile',
  CASH_DESK_CLOSE: 'cash_desk:close',
  DELIVERY_CASH_COLLECT: 'delivery:cash_collect',
  ORDER_CREATE: 'order:create',
  ORDER_COUNTER_SALE: 'order:counter_sale',
  ADMIN_USERS_MANAGE: 'admin:users:manage',
  SETTINGS_MANAGE: 'admin:settings:manage',
  ADMIN_RULES_MANAGE: 'admin:rules:manage',
  PRICING_VIEW: 'pricing:view',
  CUSTOMER_PRICING_MANAGE: 'customer:pricing_manage',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];
