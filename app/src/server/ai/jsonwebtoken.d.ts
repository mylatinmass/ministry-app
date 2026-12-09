declare module "jsonwebtoken" {
  import type { KeyObject } from "node:crypto"

  const jwt: {
    decode: (token: string, options: { complete: true }) => { header: { alg?: string; kid?: string } } | null
    verify: (token: string, key: KeyObject, options: { issuer: string; audience: string; algorithms: string[] }) =>
      string | { sub?: string; exp?: number; nonce?: string }
  }

  export default jwt
}
