# Clinicle Intelligence offline license protocol, version 1

The source of truth for the schemas is `be/ai/server/licensing/protocol.ts`. Both verification and the private Studio build use that source. License files use the extension `.license` and contain a single ASCII line, at most 32 KiB.

```text
clinicle-license-v1.<base64url(payload)>.<base64url(signature)>
```

Both base64url segments are unpadded and use their canonical encodings. The payload is canonical UTF-8 JSON. Object keys are sorted lexicographically by JavaScript UTF-16 code unit, arrays retain their order, and scalar encodings follow Node JSON.stringify. No optional fields are emitted with null. The verifier reserializes the validated payload and compares it byte-for-byte to reject duplicate keys, alternate encodings and noncanonical whitespace. This implementation uses a fixed Ed25519 signature over the ASCII literal `clinicle-license-v1.` followed by the encoded payload. The fixed purpose prefix separates this format from other Ed25519 signatures; an input cannot negotiate a signing algorithm. The key ID is lowercase hex SHA-256 of canonical DER SubjectPublicKeyInfo.

## Claims

| Claim | Form |
| --- | --- |
| `schemaVersion` | Required integer `1` |
| `productId` | Required literal `clinicle-intelligence` |
| `keyId`, `licenseId`, `customerId`, `installationId` | Required Ed25519 SPKI fingerprint and three lowercase UUIDs |
| `organization`, `plan` | Organization required and plan optional, each up to 160 characters |
| `issuedAt`, `validFrom`, `expiresAt` | Required UTC ISO 8601 timestamps with milliseconds and `Z`. Expiration is exclusive. Issuance and validity start must precede expiration. |
| `sequence` | Required positive integer ≤ JavaScript MAX_SAFE_INTEGER, monotonic within an installation |
| `features` | Required unique list, up to 128 IDs; each is a lowercase identifier up to 64 characters |
| `graceDays` | Optional integer 0–90. Starts at expiry. |
| `usageLimits`, `maxUsers` | Optional object of at most 64 named nonnegative integer limits and a positive integer user limit |
| `deployment` | Optional literal `on-premises` |
| `compatibility` | Optional minimum and/or maximum inclusive three-part release version. Prerelease suffixes on the installed version do not change the three-part comparison. |

Unknown claims are rejected by version 1. An application that adds future versions must continue to explicitly select the version and signature domain when supported. The existing legacy `omb1` enterprise licensing format is a separate protocol.

## Activation and public trust

An activation request JSON object contains `schemaVersion`, `productId`, `installationId`, `applicationVersion` and `requestedAt`. an authenticated offline channel is needed to associate the request with a particular customer.

The separate public trust JSON contains `schemaVersion`, `productId`, a positive `revision`, `keys` with `keyId` and unpadded DER `spki`, and `revokedKeys` and `revokedLicenses` arrays. A new revision is required for any trust-file content change. Revoked keys invalidate every license they signed. Retired keys may remain trusted while outstanding licenses are renewed. The trust file is authenticated by the operator's distribution channel rather than by a customer license. Install it from a signed software release or through a separately authenticated, hash-verified offline transfer. A licence file alone can never alter public trust.
