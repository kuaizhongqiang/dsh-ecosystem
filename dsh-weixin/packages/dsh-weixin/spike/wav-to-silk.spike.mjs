#!/usr/bin/env node
/**
 * Local wav → SILK feasibility experiment (issue #72, 002 §4.2 voice).
 *
 * This does NOT talk to iLink. It proves whether the optional `silk-wasm`
 * encoder can turn a 24 kHz mono 16-bit WAV into a SILK_V3 payload that decodes
 * back to PCM, which is the part we can verify offline. Whether Weixin renders
 * an outbound `voice_item` needs a scanned account (T9) and is not answered
 * here.
 *
 * `silk-wasm` is an optional dependency and is not declared in a package.json
 * yet, so either install it where Node can resolve it or point the env var at
 * its ESM entry:
 *
 *   mkdir -p /tmp/silk-exp && cd /tmp/silk-exp && npm init -y \
 *     && npm install silk-wasm@3.7.1
 *   SILK_WASM_PATH=/tmp/silk-exp/node_modules/silk-wasm/lib/index.mjs \
 *     node dsh-weixin/packages/dsh-weixin/spike/wav-to-silk.spike.mjs
 */

import { pathToFileURL } from 'node:url'

const SAMPLE_RATE = 24_000
const DURATION_MS = 500
const FREQUENCY = 440

function makeWav({ sampleRate = SAMPLE_RATE, durationMs = DURATION_MS, frequency = FREQUENCY } = {}) {
  const samples = Math.round((sampleRate * durationMs) / 1000)
  const pcm = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 12_000)
    pcm.writeInt16LE(value, i * 2)
  }

  const wav = Buffer.alloc(44 + pcm.length)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + pcm.length, 4)
  wav.write('WAVE', 8)
  wav.write('fmt ', 12)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // mono
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(pcm.length, 40)
  pcm.copy(wav, 44)
  return wav
}

async function loadSilk() {
  const override = process.env.SILK_WASM_PATH
  try {
    return override
      ? await import(pathToFileURL(override).href)
      : await import('silk-wasm')
  } catch (error) {
    console.error('silk-wasm is not installed; see the header of this file.')
    console.error(String(error?.message ?? error))
    process.exit(2)
  }
}

const silk = await loadSilk()
const wav = makeWav()

if (typeof silk.encode !== 'function' || typeof silk.decode !== 'function') {
  console.error('silk-wasm does not expose encode()/decode(); unsupported version')
  process.exit(2)
}

console.log(`wav: ${wav.length} bytes (${SAMPLE_RATE} Hz mono s16le, ${DURATION_MS} ms)`)
if (typeof silk.isWav === 'function') {
  console.log(`wav detected by silk-wasm: ${silk.isWav(wav)}`)
}

const encoded = await silk.encode(wav, 0)
const silkBytes = Buffer.from(encoded.data)
console.log(
  `silk: ${silkBytes.length} bytes, duration=${encoded.duration} ms, `
    + `isSilk=${typeof silk.isSilk === 'function' ? silk.isSilk(silkBytes) : 'n/a'}`,
)
console.log(`silk header: ${silkBytes.subarray(0, 16).toString('hex')}`)
console.log(`silk magic: ${silkBytes.subarray(0, 9).toString('latin1')}`)

const decoded = await silk.decode(silkBytes, SAMPLE_RATE)
const pcm = Buffer.from(decoded.data)
console.log(`decoded pcm: ${pcm.length} bytes, duration=${decoded.duration} ms`)
console.log(
  `pcm bytes match ${DURATION_MS} ms @ ${SAMPLE_RATE} Hz? `
    + `${pcm.length === ((SAMPLE_RATE * DURATION_MS) / 1000) * 2}`,
)
