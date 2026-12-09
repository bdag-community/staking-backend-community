export function allowedApiOrigin(origin:string|undefined, configured:string|undefined) {
  if(!origin) return true; // CLI/server reads; signed writes still verify identity.
  const allowed=(configured ?? 'http://localhost:8083,http://127.0.0.1:8083,http://localhost:3012,http://127.0.0.1:3012').split(',').map(v=>v.trim()).filter(Boolean);
  return allowed.includes(origin);
}
/** Opt in only when the API is reachable through one trusted, header-sanitizing proxy. */
export function trustedProxyHops(input: string | undefined): false | 1 {
  if (input === undefined || input === '' || input === 'false' || input === '0') return false;
  if (input === '1') return 1;
  throw new Error('TRUST_PROXY_HOPS must be 0 or 1');
}
