import { createHmac } from "node:crypto";

export interface LiveKitConfig {
  /** URL the dashboard's browser connects to. */
  url: string;
  apiKey: string;
  apiSecret: string;
  room: string;
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/**
 * LiveKit access token (HS256 JWT) that can only subscribe: dashboards watch streams, the capture
 * host publishes them. Spec: short-lived (5 min), minted per subscribe.
 */
export function subscribeToken(cfg: LiveKitConfig, identity: string, ttlSeconds = 300): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      iss: cfg.apiKey,
      sub: identity,
      name: identity,
      nbf: now - 10,
      exp: now + ttlSeconds,
      video: {
        room: cfg.room,
        roomJoin: true,
        canSubscribe: true,
        canPublish: false,
        canPublishData: false,
        hidden: true, // dashboards don't show up as participants
      },
    }),
  );
  const sig = createHmac("sha256", cfg.apiSecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}
