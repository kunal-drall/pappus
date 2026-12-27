// What the server knows about a request once it has been authenticated.

export type Mode = 'test' | 'live';

export interface ApiKeyContext {
  id: string;
  workspaceId: string;
  mode: Mode;
  kind: 'secret' | 'publishable';
}

export interface SessionContext {
  userId: string;
  workspaceId: string;
  /** sha256 of the cookie value, the sessions table's key. */
  hash: string;
}

export interface RequestContext {
  requestId: string;
  /** Rate-limit identity: the API key when there is one, else the client address. */
  client: string;
  ip: string;
  origin: string | null;
  userAgent: string | null;
  /** True when the request reached us over HTTPS (directly or through the proxy). */
  secure: boolean;
  key: ApiKeyContext | null;
  session: SessionContext | null;
  /** Response headers a handler wants to add (Set-Cookie may repeat). */
  responseHeaders: Array<[string, string]>;
}

export const modeOfNetwork = (network: string): Mode => (network === 'mainnet' ? 'live' : 'test');
export const networkOfMode = (mode: Mode) => (mode === 'live' ? 'mainnet' : 'testnet');
export const isMode = (value: unknown): value is Mode => value === 'test' || value === 'live';

/** Where links in API answers and events point: PAPPUS_PUBLIC_URL, else https://pappus.dev. */
export function publicOrigin(): string {
  const configured = process.env.PAPPUS_PUBLIC_URL?.trim();
  return (configured || 'https://pappus.dev').replace(/\/+$/, '');
}
