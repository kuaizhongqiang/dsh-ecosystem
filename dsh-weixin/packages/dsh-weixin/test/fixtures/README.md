# inbound 测试夹具

- `plaintext-image.bin`：53 字节伪 PNG（8 字节 PNG magic + 文本 + 0x42 填充），仅用于单测。
- `encrypted-image.bin`：上述明文的 AES-128-ECB/PKCS7 密文（64 字节）。
- `encrypted-image.key.txt`：夹具 key `00112233445566778899aabbccddeeff`（测试专用，非真实密钥）。
- `fixture-updates.json`：getupdates 响应夹具，覆盖 5 种 item + 一条无转写语音；所有 id/token 均为假值。

重新生成方法（Node 24）：

```bash
node - <<'EOF'
import { createCipheriv } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
const plain = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.from('dsh-weixin inbound media fixture\n', 'utf8'),
  Buffer.alloc(12, 0x42),
])
const cipher = createCipheriv('aes-128-ecb', key, null)
writeFileSync('plaintext-image.bin', plain)
writeFileSync('encrypted-image.bin', Buffer.concat([cipher.update(plain), cipher.final()]))
EOF
```

测试不联网：`fetch` 由单测注入，读取 `encrypted-image.bin` 模拟 CDN。
