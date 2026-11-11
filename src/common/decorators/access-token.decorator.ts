import { createParamDecorator, ExecutionContext } from '@nestjs/common';

/**
 * Raw access token of the caller, captured by JwtAuthGuard for service-to-service forwarding.
 */
export const AccessToken = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const request = ctx.switchToHttp().getRequest();
    return request.accessToken;
  },
);
