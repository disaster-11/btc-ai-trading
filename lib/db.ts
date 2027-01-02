
import { neon } from '@neondatabase/serverless';

function getDatabaseUrl(): string {
  // Neon/Vercel may expose DATABASE_URL on Preview and POSTGRES_URL_NON_POOLING
  // on Production. Both are environment-scoped to their intended Neon branch.
  const databaseUrl =
    process.env.DATABASE_URL ??
    process.env.POSTGRES_URL_NON_POOLING ??
    process.env.POSTGRES_URL;

  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL, POSTGRES_URL_NON_POOLING, or POSTGRES_URL environment variable is missing.',
    );
  }

  return databaseUrl;
}

export function getDatabase() {
  const databaseUrl = getDatabaseUrl();

  return neon(databaseUrl);
}
