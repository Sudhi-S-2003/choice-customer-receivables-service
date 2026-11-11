import { HttpException, HttpStatus, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { currentTraceId, TRACE_HEADER } from '../logging/log-context';

const logger = new Logger('DownstreamHttp');

export interface DownstreamRequest {
  service: string;
  baseUrl: string;
  path: string;
  method?: 'GET' | 'POST';
  token: string;
  // Book the call acts on; the target scopes by it (AGENT.md §3.6)
  companyId?: string;
  body?: unknown;
  timeoutMs: number;
}

/**
 * Calls a sibling Choice ERP service, forwarding the caller's access token, and unwraps the
 * standard { success, data } envelope. Downstream 4xx errors are re-raised with their own code;
 * network failures and 5xx become 503 DOWNSTREAM_UNAVAILABLE.
 */
export async function callDownstream<T>(req: DownstreamRequest): Promise<T> {
  const traceId = currentTraceId();
  let res: Response;
  try {
    res = await fetch(`${req.baseUrl.replace(/\/$/, '')}${req.path}`, {
      method: req.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${req.token}`,
        'Content-Type': 'application/json',
        ...(req.companyId ? { 'X-Company-Id': req.companyId } : {}),
        ...(traceId ? { [TRACE_HEADER]: traceId } : {}),
      },
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: AbortSignal.timeout(req.timeoutMs),
    });
  } catch (err: any) {
    logger.error(`${req.service} ${req.path}: ${err.message}`);
    throw new ServiceUnavailableException({
      error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
      message: `${req.service} is unreachable`,
    });
  }

  const payload: any = await res.json().catch(() => null);

  if (res.ok) {
    return (payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload) as T;
  }

  if (res.status >= 500 || !payload) {
    throw new ServiceUnavailableException({
      error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
      message: `${req.service} failed with HTTP ${res.status}`,
    });
  }

  const error = payload.error ?? {};
  throw new HttpException(
    {
      error: error.code ?? 'DOWNSTREAM_ERROR',
      message: error.message ?? `${req.service} rejected the request`,
      details: error.details ?? null,
    },
    res.status as HttpStatus,
  );
}
