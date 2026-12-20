
import { NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const sql = getDatabase();

    const result = await sql`
      SELECT
        NOW() AS server_time,
        current_database() AS database_name
    `;

    return NextResponse.json({
      success: true,
      message: 'Neon database connection successful.',
      database: result[0].database_name,
      serverTime: result[0].server_time,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error(
      'Database connection test failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );

    return NextResponse.json(
      {
        success: false,
        message: 'Database connection failed.',
        error: 'Check Vercel environment variables and database settings.',
      },
      { status: 500 }
    );
  }
}
