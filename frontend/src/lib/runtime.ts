const DEFAULT_API_BASE = 'http://localhost:4000';

export const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? DEFAULT_API_BASE).replace(/\/+$/, '');
