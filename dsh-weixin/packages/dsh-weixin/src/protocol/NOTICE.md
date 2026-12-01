# NOTICE — vendored iLink protocol layer

This directory adapts the protocol layer of the Tencent npm package
`@tencent-weixin/openclaw-weixin` for dsh-weixin.

| 项 | 值 |
|---|---|
| Package | `@tencent-weixin/openclaw-weixin` |
| Version | `2.4.10` |
| Author / license | Tencent / MIT (see `LICENSE` in this directory) |
| Source | <https://github.com/Tencent/openclaw-weixin> |
| Tag | `v2.4.10` |
| Commit | `c6643f6f0ac03574eb126f2d69569ea4267cc3c6` (peeled commit of tag `v2.4.10`) |
| npm tarball | <https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/-/openclaw-weixin-2.4.10.tgz> |
| npm integrity | `sha512-qCN7rFtBK5BO/i5YGEJLdpC/8WQrm0dtPlQ0xNxku4RSyzGaRsiBoLVheU5hgpoOIBvfc5pUwKTktMbROLcIVg==` |
| npm shasum | `e50fdb193d5eda3b7d0090bd4b8ea0a53491bbe4` |

## Files adapted

- `src/api/api.ts` → `http.mjs`, `api.mjs`, `headers.mjs`, `errors.mjs`
- `src/api/types.ts` → `constants.mjs`
- `src/auth/login-qr.ts` → `auth.mjs`
- `src/cdn/aes-ecb.ts`, `src/cdn/cdn-url.ts`, `src/cdn/cdn-upload.ts`,
  `src/cdn/pic-decrypt.ts`, `src/cdn/upload.ts` → `cdn.mjs`, `media.mjs`
- `src/media/silk-transcode.ts` → `media.mjs`
- `src/api/session-guard.ts` (`-14` semantics) → `errors.mjs`

## Local changes

- Removed the `openclaw/*` plugin-sdk dependency, `qrcode-terminal` display and
  config/Zod plumbing; the layer is pure ESM with injected `fetch`, clock,
  logger and account descriptors.
- Split the TypeScript sources into `.mjs` modules with JSDoc types; no build
  step and no new runtime dependencies.
- Reused the AES/CDN and text-splitting implementations by the existing
  `src/inbound` and `src/outbound` modules instead of keeping second copies.
- Logs never include request bodies, headers, tokens or QR contents (003 §5).

The upstream `LICENSE` text is reproduced verbatim in `LICENSE`.
