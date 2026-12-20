
import { neon } from '@neondatabase/serverless';

function getDatabaseUrl(): string {
  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is missing.');
  }

  return databaseUrl;
}

export function getDatabase() {
  const databaseUrl = getDatabaseUrl();

  return neon(databaseUrl);
}
