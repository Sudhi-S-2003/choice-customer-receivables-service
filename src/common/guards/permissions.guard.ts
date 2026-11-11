import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const { user } = context.switchToHttp().getRequest();

    if (!requiredPermissions || requiredPermissions.length === 0) {
      // A route open to any signed-in person names no permission a service token could hold, so it is not for one
      if (typeof user?.id === 'string' && user.id.startsWith('svc:')) {
        throw new ForbiddenException('AUTH_INSUFFICIENT_PERMISSIONS');
      }
      return true;
    }

    if (!user || !user.permissions) {
      throw new ForbiddenException('AUTH_INSUFFICIENT_PERMISSIONS');
    }

    const userPerms: string[] = user.permissions;

    // Superuser wildcard check
    if (userPerms.includes('*') || userPerms.includes('*.*')) {
      return true;
    }

    const hasAccess = requiredPermissions.some((perm) => userPerms.includes(perm));
    if (!hasAccess) {
      throw new ForbiddenException(
        `Operation requires one of permissions: [${requiredPermissions.join(', ')}]`,
      );
    }

    return true;
  }
}
