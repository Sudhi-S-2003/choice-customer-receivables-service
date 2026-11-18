/** Identity on every log line; the status and health routes never show the version. */
export const SERVICE_METADATA = {
  name: 'customer-receivables-service',
  port: 4002,
  version: process.env.APP_VERSION?.trim() || 'dev',
} as const;
