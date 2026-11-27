// Bundled into static/keys.js for the public join page. Keys are created in
// the visitor's browser and never sent to the server; only the public key is.
import {schnorr} from '@noble/curves/secp256k1'
import {bytesToHex} from '@noble/hashes/utils'

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  let chk = 1
  for (const v of values) {
    const top = chk >>> 25
    chk = ((chk & 0x1ffffff) << 5) ^ v
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]
  }
  return chk >>> 0
}

function hrpExpand(hrp) {
  return [...hrp].map(c => c.charCodeAt(0) >> 5).concat([0], [...hrp].map(c => c.charCodeAt(0) & 31))
}

function toWords(bytes) {
  let acc = 0
  let bits = 0
  const words = []
  for (const byte of bytes) {
    acc = (acc << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      words.push((acc >> bits) & 31)
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31)
  return words
}

function encode(hrp, bytes) {
  const words = toWords(bytes)
  const checksum = polymod(hrpExpand(hrp).concat(words, [0, 0, 0, 0, 0, 0])) ^ 1
  const check = []
  for (let i = 0; i < 6; i++) check.push((checksum >> (5 * (5 - i))) & 31)
  return hrp + '1' + words.concat(check).map(w => CHARSET[w]).join('')
}

function generate() {
  const secret = schnorr.utils.randomPrivateKey()
  const pubkey = schnorr.getPublicKey(secret)
  return {
    secretHex: bytesToHex(secret),
    nsec: encode('nsec', secret),
    pubkeyHex: bytesToHex(pubkey),
    npub: encode('npub', pubkey)
  }
}

window.NostrJoinKeys = {generate, encode}
