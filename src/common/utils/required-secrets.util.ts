import { createPublicKey } from 'crypto';
import { SERVICE_METADATA } from '../constants/service.constant';
import { keyId, readPrivateKey, readPublicKey } from './jwt-keys.util';

const REQUIRED_SECRETS = ['COOKIE_SECRET'];

const MIN_SECRET_LENGTH = 32;

// The sample values in .env.example and earlier versions of it. Long enough to pass the length check, and public
const SAMPLE_VALUE = /change-me|choice-super-secret/i;

const USER_TOKEN_SIGNER = 'auth-staff-service';
const SERVICE_TOKEN_SIGNER = 'notification-email-service';
const SERVICE_TOKEN_VERIFIER = 'compliance-einvoice-service';

function productionProblems(): string[] {
  const samples = REQUIRED_SECRETS.filter((name) => SAMPLE_VALUE.test(process.env[name] ?? '')).map((name) => `${name} still holds the sample value`);
  const readers = Object.keys(process.env)
    .filter((name) => name.endsWith('_READ_DATABASE_URL') && SAMPLE_VALUE.test(process.env[name] ?? ''))
    .map((name) => `${name} still holds the sample reader password`);
  return [...samples, ...readers];
}

/** One bad key is one line in the refusal, and no line ever carries key material. */
function attempt(problems: string[], check: () => void): void {
  try {
    check();
  } catch (err) {
    problems.push((err as Error).message);
  }
}

function jwtKeyProblems(service: string): string[] {
  const problems: string[] = [];

  attempt(problems, () => {
    const current = readPublicKey('JWT_PUBLIC_KEY');
    if (!current) throw new Error('JWT_PUBLIC_KEY is not set');
    readPublicKey('JWT_PUBLIC_KEY_PREVIOUS');

    if (service === USER_TOKEN_SIGNER) {
      const signing = readPrivateKey('JWT_PRIVATE_KEY');
      if (!signing) throw new Error('JWT_PRIVATE_KEY is not set');
      if (keyId(createPublicKey(signing)) !== keyId(current)) throw new Error('JWT_PRIVATE_KEY does not match JWT_PUBLIC_KEY');
    }
    if (service === SERVICE_TOKEN_VERIFIER) {
      const verifying = readPublicKey('SERVICE_JWT_PUBLIC_KEY');
      readPublicKey('SERVICE_JWT_PUBLIC_KEY_PREVIOUS');
      // One pair for both would let a token signed for one job pass as the other
      if (verifying && keyId(verifying) === keyId(current)) throw new Error('SERVICE_JWT_PUBLIC_KEY must differ from JWT_PUBLIC_KEY');
    }
    if (service === SERVICE_TOKEN_SIGNER) {
      const signing = readPrivateKey('SERVICE_JWT_PRIVATE_KEY');
      if (signing && keyId(createPublicKey(signing)) === keyId(current)) throw new Error('SERVICE_JWT_PRIVATE_KEY must differ from the JWT_PUBLIC_KEY pair');
    }
  });

  // A signing key anywhere else means someone can mint tokens from a service that never needs to
  if (service !== USER_TOKEN_SIGNER && process.env.JWT_PRIVATE_KEY?.trim()) {
    problems.push(`JWT_PRIVATE_KEY must not be set here: only ${USER_TOKEN_SIGNER} signs user tokens`);
  }
  if (service !== SERVICE_TOKEN_SIGNER && process.env.SERVICE_JWT_PRIVATE_KEY?.trim()) {
    problems.push(`SERVICE_JWT_PRIVATE_KEY must not be set here: only ${SERVICE_TOKEN_SIGNER} signs service tokens`);
  }
  return problems;
}

/**
 * No default exists for these: with one in the source, a missing variable would let anyone forge tokens.
 * Call after AppModule is imported, because ConfigModule.forRoot loads .env at that point.
 */
export function assertRequiredSecrets(): void {
  const problems = REQUIRED_SECRETS.flatMap((name) => {
    const value = process.env[name];
    if (!value) return [`${name} is not set`];
    return value.length < MIN_SECRET_LENGTH ? [`${name} is shorter than ${MIN_SECRET_LENGTH} characters`] : [];
  });
  problems.push(...jwtKeyProblems(SERVICE_METADATA.name));
  if (process.env.NODE_ENV === 'production') problems.push(...productionProblems());
  if (problems.length > 0) {
    throw new Error(`${problems.join('; ')}. Set them through the secrets manager, or .env locally (services/scripts/generate-jwt-keys.js makes the key pairs).`);
  }
}
