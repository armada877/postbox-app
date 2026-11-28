import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const ES256 = -7;
const CHALLENGE_MS = 5 * 60_000;
export const SESSION_MS = 7 * 24 * 60 * 60_000;
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

export class AuthError extends Error {}

const b64url = (data: Buffer) => data.toString("base64url");
const fromB64url = (text: unknown) => {
  if (typeof text !== "string" || !/^[\w-]*$/.test(text)) throw new AuthError("bad encoding");
  return Buffer.from(text, "base64url");
};
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();

export class Passkeys {
  private db: DatabaseSync;
  private origin: string;
  private rpId: string;
  private challenges = new Map<string, number>();

  constructor(db: DatabaseSync, origin: string) {
    this.db = db;
    this.origin = origin;
    this.rpId = new URL(origin).hostname;
    db.exec("create table if not exists passkeys (id text primary key, public_key text not null, counter integer not null)");
    db.exec("create table if not exists sessions (token_hash text primary key, expires integer not null)");
  }

  hasPasskey() {
    return this.db.prepare("select count(*) as n from passkeys").get()!.n !== 0;
  }

  private newChallenge() {
    const challenge = b64url(randomBytes(32));
    this.challenges.set(challenge, Date.now() + CHALLENGE_MS);
    return challenge;
  }

  private checkClientData(clientDataJSON: Buffer, type: string) {
    let clientData;
    try {
      clientData = JSON.parse(clientDataJSON.toString("utf8"));
    } catch {
      throw new AuthError("bad client data");
    }
    const expires = this.challenges.get(clientData.challenge);
    this.challenges.delete(clientData.challenge);
    if (!expires || expires < Date.now()) throw new AuthError("unknown challenge");
    if (clientData.type !== type) throw new AuthError("wrong type");
    if (clientData.origin !== this.origin) throw new AuthError("wrong origin");
  }

  private checkAuthData(authData: Buffer) {
    if (authData.length < 37) throw new AuthError("short authenticator data");
    if (!authData.subarray(0, 32).equals(sha256(this.rpId))) throw new AuthError("wrong relying party");
    const flags = authData[32];
    if (!(flags & FLAG_USER_PRESENT) || !(flags & FLAG_USER_VERIFIED)) throw new AuthError("no user verification");
    return authData.readUInt32BE(33);
  }

  private enrollCode: string | null = null;

  newEnrollCode() {
    this.enrollCode = this.hasPasskey() ? null : b64url(randomBytes(9));
    return this.enrollCode;
  }

  private checkEnrollCode(code: unknown) {
    if (this.enrollCode === null || typeof code !== "string") throw new AuthError("no enrollment code");
    const given = sha256(code);
    if (!timingSafeEqual(given, sha256(this.enrollCode))) throw new AuthError("wrong enrollment code");
  }

  registerOptions(body: any) {
    if (this.hasPasskey()) throw new AuthError("a passkey exists already");
    this.checkEnrollCode(body?.code);
    return {
      challenge: this.newChallenge(),
      rp: { id: this.rpId, name: "Postbox" },
      user: { id: b64url(Buffer.from("postbox-owner")), name: "postbox", displayName: "Postbox" },
      pubKeyCredParams: [{ type: "public-key", alg: ES256 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      attestation: "none",
    };
  }

  register(body: any) {
    if (this.hasPasskey()) throw new AuthError("a passkey exists already");
    this.checkEnrollCode(body?.code);
    this.checkClientData(fromB64url(body?.clientDataJSON), "webauthn.create");
    this.checkAuthData(fromB64url(body.authenticatorData));
    if (body.publicKeyAlgorithm !== ES256) throw new AuthError("only ES256");
    const publicKey = fromB64url(body.publicKey);
    createPublicKey({ key: publicKey, format: "der", type: "spki" });
    const id = b64url(fromB64url(body.id));
    this.db.prepare("insert into passkeys (id, public_key, counter) values (?, ?, 0)").run(id, b64url(publicKey));
    this.enrollCode = null;
    return this.newSession();
  }

  loginOptions() {
    const ids = this.db.prepare("select id from passkeys").all().map((row: any) => ({ type: "public-key", id: row.id }));
    return { challenge: this.newChallenge(), rpId: this.rpId, allowCredentials: ids, userVerification: "required" };
  }

  login(body: any) {
    const clientDataJSON = fromB64url(body?.clientDataJSON);
    this.checkClientData(clientDataJSON, "webauthn.get");
    const authData = fromB64url(body.authenticatorData);
    const counter = this.checkAuthData(authData);
    const row: any = this.db.prepare("select * from passkeys where id = ?").get(b64url(fromB64url(body.id)));
    if (!row) throw new AuthError("unknown passkey");
    const key = createPublicKey({ key: fromB64url(row.public_key), format: "der", type: "spki" });
    const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
    if (!verify("sha256", signed, { key, dsaEncoding: "der" }, fromB64url(body.signature))) throw new AuthError("bad signature");
    if (counter !== 0 && counter <= row.counter) throw new AuthError("counter went back");
    this.db.prepare("update passkeys set counter = ? where id = ?").run(counter, row.id);
    return this.newSession();
  }

  private newSession() {
    const token = b64url(randomBytes(32));
    this.db.prepare("insert into sessions (token_hash, expires) values (?, ?)").run(b64url(sha256(token)), Date.now() + SESSION_MS);
    return token;
  }

  isSession(cookieHeader: string | undefined) {
    this.db.prepare("delete from sessions where expires <= ?").run(Date.now());
    const token = /(?:^|;\s*)postbox_session=([\w-]+)/.exec(cookieHeader ?? "")?.[1];
    if (token === undefined) return false;
    return this.db.prepare("select 1 from sessions where token_hash = ?").get(b64url(sha256(token))) !== undefined;
  }

  endAllSessions() {
    this.db.exec("delete from sessions");
  }
}
