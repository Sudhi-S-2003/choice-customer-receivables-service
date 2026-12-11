import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { RedisService } from '../../infrastructure/cache/redis.service';
import { COOKIE_NAMES } from '../constants/auth.constants';
import { REDIS_KEYS } from '../constants/redis-keys.constant';
import { setLogUserId } from '../../infrastructure/logging/log-context';
import { assertRequestedCompanyAllowed, companiesFromToken } from '../utils/company-access.util';
import { verifyServiceToken, verifyUserToken } from '../utils/jwt-keys.util';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private redisService: RedisService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();

    // Dual extraction: Bearer Header (for Mobile App) OR Cookie (for Web Browser)
    let token: string | undefined;
    const authHeader = request.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    } else if (request.cookies?.[COOKIE_NAMES.ACCESS_TOKEN]) {
      token = request.cookies[COOKIE_NAMES.ACCESS_TOKEN];
    } else if (request.headers['x-access-token']) {
      token = request.headers['x-access-token'] as string;
    }

    if (!token) {
      throw new UnauthorizedException('Missing or invalid Authorization token (Header or Cookie required)');
    }

    let decoded: any;
    try {
      // RS256 only, on the public key the token's kid names; issuer, audience and expiry are checked here
      decoded = verifyUserToken(token);
    } catch (err) {
      return this.acceptServiceToken(request, token);
    }

    // Without a session the token could never be revoked; login, refresh and remember-me all issue one
    if (!decoded?.sub || !decoded?.sessionId) {
      throw new UnauthorizedException('Token is expired or invalid');
    }

    // Check Redis session cache using central constant key helper (< 0.5ms)
    const sessionKey = REDIS_KEYS.session(decoded.sub, decoded.sessionId);
    let sessionData: string | null;
    try {
      sessionData = await this.redisService.get(sessionKey);
    } catch {
      // Fail closed: a revoked session must never pass because Redis is down
      throw new ServiceUnavailableException({
        error: 'SESSION_STORE_UNAVAILABLE',
        message: 'Your session cannot be verified right now. Please try again shortly.',
      });
    }
    if (!sessionData) {
      throw new UnauthorizedException('Session has been revoked or expired');
    }

    const companies = companiesFromToken(decoded.companies);
    assertRequestedCompanyAllowed(request.headers['x-company-id'], companies);

    request.user = {
      id: decoded.sub,
      code: decoded.code,
      name: decoded.name,
      email: decoded.email,
      roleId: decoded.roleId,
      roleCode: decoded.roleCode,
      roleName: decoded.roleName,
      permissions: decoded.permissions || [],
      sessionId: decoded.sessionId,
      companies,
    };
    setLogUserId(decoded.sub);
    // Forwarded as Bearer on a synchronous call to inventory-godown-service
    request.accessToken = token;

    return true;
  }

  // AGENT.md 3.8: no human and no session to revoke, so it is short-lived and carries an explicit list. tally-sync-service
  // (POST /internal/customers/:id/tally-group-synced) and notification-email-service (the receipt and statement PDFs, 0.2.0 D2-48)
  private acceptServiceToken(request: any, token: string): boolean {
    let decoded: any;
    try {
      // Its own key pair and audience: a user token cannot pass here, nor a service token above. No key set refuses all
      decoded = verifyServiceToken(token);
    } catch (err) {
      throw new UnauthorizedException('Token is expired or invalid');
    }

    // PermissionsGuard treats both * and *.* as superuser, and guards check an explicit list here
    const permissions = decoded?.permissions;
    if (
      typeof decoded?.sub !== 'string' ||
      !decoded.sub.startsWith('svc:') ||
      !Array.isArray(permissions) ||
      permissions.includes('*') ||
      permissions.includes('*.*')
    ) {
      throw new UnauthorizedException('Token is expired or invalid');
    }

    // The token names the books it may work in, like a person's
    const companies = companiesFromToken(decoded?.companies);
    assertRequestedCompanyAllowed(request.headers['x-company-id'], companies);

    request.user = {
      id: decoded.sub,
      code: '',
      name: '',
      email: '',
      roleId: '',
      roleCode: '',
      roleName: '',
      permissions,
      sessionId: '',
      companies,
    };
    setLogUserId(decoded.sub);

    return true;
  }
}
