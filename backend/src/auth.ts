import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config';
import { sql } from './db';

export interface AuthRequest extends Request { userId?: string; authVersion?: number }

/** Require a valid bearer token and attach its subject to the request. */
export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = req.header('authorization')?.replace(/^Bearer\s+/i, '');
    if (!token) throw new Error('Missing bearer token');
    const claims = jwt.verify(token, config.jwtSecret) as { userId: string; version?: number };
    const account = await sql.query("SELECT account_status,auth_version FROM users WHERE id=$1", [claims.userId]);
    if (!account.rowCount || account.rows[0].account_status !== 'active' || Number(account.rows[0].auth_version) !== (claims.version ?? 0)) {
      res.status(401).json({ error: 'This account session is no longer active' });
      return;
    }
    req.userId = claims.userId;
    req.authVersion = claims.version ?? 0;
    next();
  } catch { res.status(401).json({ error: 'A valid bearer token is required' }); }
}

/** Sign a short-lived token for API and Socket.IO authentication. */
export function createToken(userId: string, version = 0): string {
  return jwt.sign({ userId, version }, config.jwtSecret, { expiresIn: '12h' });
}
