# Vendored files

Served to the browser as-is. Not modified; replace the whole file to upgrade.

| File | Source | Version | License |
|---|---|---|---|
| `qrcode.mjs` | [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, `dist/qrcode.mjs` from the npm tarball | 2.0.4 | MIT (header of the file) |

sha256 of `qrcode.mjs`: `ea91d7118a5395289170da848b7c6758b996163bfbccf312591ab65a4911b7c0`

To upgrade:

```bash
npm pack qrcode-generator@<version>
tar -xzf qrcode-generator-<version>.tgz package/dist/qrcode.mjs
cp package/dist/qrcode.mjs public/vendor/qrcode.mjs
```
