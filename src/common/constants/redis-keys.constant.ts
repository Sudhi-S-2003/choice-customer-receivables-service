/**
 * Every Redis key customer-receivables-service uses is defined here; nothing else may build a key string (AGENT.md §3.10).
 * Format: choice:<env>:<owner>:<scope>:<entity>:<id>
 */

const ENV = process.env.REDIS_KEY_ENV ?? 'prod';

export const REDIS_KEYS = {
  /**
   * Session registry (written by auth-staff-service, read by every service's JwtAuthGuard).
   * The key's presence is what makes a session valid, so it must stay identical in all services.
   */
  session: (userId: string, sessionId: string) => `choice:${ENV}:auth:session:${userId}:${sessionId}`,
} as const;
