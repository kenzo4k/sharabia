import dotenv from 'dotenv';

dotenv.config();

export const JWT_SECRET = process.env.JWT_SECRET;
const MIN_JWT_SECRET_LENGTH = 32;

/**
 * Validate required environment variables. Throws with a descriptive message
 * so the process fails closed instead of running with insecure defaults.
 * Called explicitly at server startup (see server.js).
 */
export function validateEnv(env = process.env) {
  if (!env.MONGODB_URI) {
    throw new Error('MONGODB_URI environment variable is required');
  }
  if (!env.JWT_SECRET || env.JWT_SECRET.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET environment variable is required and must be at least ${MIN_JWT_SECRET_LENGTH} characters`
    );
  }
  if (env.NODE_ENV === 'production' && !env.CLIENT_URL) {
    throw new Error('CLIENT_URL environment variable is required in production');
  }
  return true;
}

/**
 * Return the JWT secret or throw. Used at every sign/verify site so no
 * code path can silently fall back to a known default secret.
 */
export function getJwtSecret() {
  if (!JWT_SECRET || JWT_SECRET.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET environment variable is required and must be at least ${MIN_JWT_SECRET_LENGTH} characters`
    );
  }
  return JWT_SECRET;
}
