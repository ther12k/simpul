/** Simulated ES256 platform authenticator for tests (virtual authenticator).
 * Produces WebAuthn registration (fmt none) + assertion (DER signature)
 * payloads in the JSON shape the browser client sends. */
import { base64UrlToBytes, bytesToBase64Url } from "lugas";

export const TEST_ORIGIN = "http://localhost:3000";
export const authHeaders = { origin: TEST_ORIGIN, "content-type": "application/json" };

function cbor(value: unknown): Uint8Array {
  const chunks: number[] = [];
  const head = (major: number, info: number) => {
    if (info < 24) chunks.push((major << 5) | info);
    else if (info < 256) chunks.push((major << 5) | 24, info);
    else chunks.push((major << 5) | 25, info >> 8, info & 0xff);
  };
  const encode = (v: unknown): void => {
    if (typeof v === "number") { if (v >= 0) head(0, v); else head(1, -1 - v); }
    else if (typeof v === "string") {
      const bytes = new TextEncoder().encode(v);
      head(3, bytes.length); chunks.push(...bytes);
    } else if (v instanceof Uint8Array) { head(2, v.length); chunks.push(...v); }
    else if (v instanceof Map) {
      head(5, v.size);
      for (const [k, val] of v) { encode(k); encode(val); }
    } else throw new Error("unsupported fixture");
  };
  encode(value);
  return new Uint8Array(chunks);
}

export class VirtualAuthenticator {
  credentialId = crypto.getRandomValues(new Uint8Array(16));
  counter = 0;
  private keyPair!: CryptoKeyPair;

  static async create(): Promise<VirtualAuthenticator> {
    const auth = new VirtualAuthenticator();
    auth.keyPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
    ) as CryptoKeyPair;
    return auth;
  }

  get id(): string { return bytesToBase64Url(this.credentialId); }

  private async rpHash(): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode("localhost") as never,
    ));
  }

  async registrationResponse(challenge: string) {
    const jwk = await crypto.subtle.exportKey("jwk", this.keyPair.publicKey);
    const cose = cbor(new Map<number, unknown>([
      [1, 2], [3, -7], [-1, 1],
      [-2, base64UrlToBytes(jwk.x!)], [-3, base64UrlToBytes(jwk.y!)],
    ]));
    const head = new Uint8Array(37);
    head.set(await this.rpHash());
    head[32] = 0x01 | 0x04 | 0x40; // UP | UV | attested credential data
    const tail = new Uint8Array(16 + 2 + this.credentialId.length + cose.length);
    new DataView(tail.buffer).setUint16(16, this.credentialId.length);
    tail.set(this.credentialId, 18);
    tail.set(cose, 18 + this.credentialId.length);
    const authData = new Uint8Array(head.length + tail.length);
    authData.set(head); authData.set(tail, head.length);
    const clientData = new TextEncoder().encode(JSON.stringify({
      type: "webauthn.create", challenge, origin: TEST_ORIGIN, crossOrigin: false,
    }));
    const attestationObject = cbor(new Map<string, unknown>([
      ["fmt", "none"], ["attStmt", new Map()], ["authData", authData],
    ]));
    return {
      id: this.id,
      response: {
        clientDataJSON: bytesToBase64Url(clientData),
        attestationObject: bytesToBase64Url(attestationObject),
        transports: ["internal"],
      },
    };
  }

  async assertionResponse(challenge: string) {
    this.counter += 1;
    const clientData = new TextEncoder().encode(JSON.stringify({
      type: "webauthn.get", challenge, origin: TEST_ORIGIN, crossOrigin: false,
    }));
    const authData = new Uint8Array(37);
    authData.set(await this.rpHash());
    authData[32] = 0x01 | 0x04; // UP | UV
    new DataView(authData.buffer).setUint32(33, this.counter);
    const signed = new Uint8Array(authData.length + 32);
    signed.set(authData);
    signed.set(new Uint8Array(await crypto.subtle.digest("SHA-256", clientData as never)), authData.length);
    const raw = new Uint8Array(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, this.keyPair.privateKey, signed as never,
    ));
    const derInt = (part: Uint8Array) => {
      let trimmed = part;
      while (trimmed.length > 1 && trimmed[0] === 0) trimmed = trimmed.subarray(1);
      const body = trimmed[0]! & 0x80 ? new Uint8Array([0, ...trimmed]) : trimmed;
      return new Uint8Array([0x02, body.length, ...body]);
    };
    const r = derInt(raw.subarray(0, 32));
    const s = derInt(raw.subarray(32));
    const der = new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
    return {
      id: this.id,
      response: {
        clientDataJSON: bytesToBase64Url(clientData),
        authenticatorData: bytesToBase64Url(authData),
        signature: bytesToBase64Url(der),
      },
    };
  }
}

export async function registerPasskey(
  base: string, name: string, extra: Record<string, unknown> = {}, cookie?: string,
): Promise<{ res: Response; cookie: string; authenticator: VirtualAuthenticator; body: any }> {
  const authenticator = await VirtualAuthenticator.create();
  const headers = { ...authHeaders, ...(cookie ? { cookie } : {}) };
  const optRes = await fetch(`${base}api/auth/register/options`, {
    method: "POST", headers, body: JSON.stringify({ name, ...extra }),
  });
  const opt = await optRes.json() as any;
  if (optRes.status !== 200) return { res: optRes, cookie: "", authenticator, body: opt };
  const res = await fetch(`${base}api/auth/register/verify`, {
    method: "POST", headers,
    body: JSON.stringify({
      userId: opt.userId, challenge: opt.challenge,
      response: await authenticator.registrationResponse(opt.challenge),
    }),
  });
  const setCookie = res.headers.get("set-cookie") ?? "";
  return { res, cookie: setCookie.split(";")[0]!, authenticator, body: await res.clone().json().catch(() => ({})) };
}

export async function loginPasskey(
  base: string, authenticator: VirtualAuthenticator,
): Promise<{ res: Response; cookie: string }> {
  const optRes = await fetch(`${base}api/auth/login/options`, {
    method: "POST", headers: authHeaders, body: "{}",
  });
  const opt = await optRes.json() as any;
  const res = await fetch(`${base}api/auth/login/verify`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({
      challenge: opt.challenge,
      response: await authenticator.assertionResponse(opt.challenge),
    }),
  });
  return { res, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0]! };
}
