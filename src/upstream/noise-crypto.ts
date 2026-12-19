import { webcrypto } from 'node:crypto';

const subtle = webcrypto.subtle;

/** Concatenates multiple `Uint8Array` slices into a single contiguous `Uint8Array`. */
export function concatBytes(...arrays: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const arr of arrays) {
    total += arr.length;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

/** Returns an `ArrayBuffer` view sliced tightly to the provided `Uint8Array`'s byte range. */
export function bufferSlice(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Overwrites a byte array in place with zeroes to clear key material. */
export function wipeBytes(bytes: Uint8Array | null | undefined): void {
  if (bytes !== null && bytes !== undefined) {
    bytes.fill(0);
  }
}

/** Constant-time byte array equality check. */
export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

const LOW_ORDER_POINTS: readonly Uint8Array[] = [
  new Uint8Array(32).fill(0),
  new Uint8Array([1, ...new Array<number>(31).fill(0)]),
  new Uint8Array([
    224, 235, 122, 124, 59, 65, 184, 174, 22, 86, 227, 250, 241, 159, 196, 106,
    218, 9, 141, 235, 156, 50, 177, 253, 134, 98, 5, 22, 95, 73, 184, 0,
  ]),
  new Uint8Array([
    95, 156, 149, 188, 163, 80, 140, 36, 177, 208, 177, 85, 156, 131, 239, 91,
    4, 68, 92, 196, 88, 28, 142, 134, 216, 34, 78, 221, 208, 159, 17, 87,
  ]),
  new Uint8Array([236, ...new Array<number>(30).fill(255), 127]),
  new Uint8Array([237, ...new Array<number>(30).fill(255), 127]),
  new Uint8Array([238, ...new Array<number>(30).fill(255), 127]),
];

/** Generated X25519 key pair containing the non-extractable private key and 32-byte raw public key. */
export interface X25519KeyPair {
  readonly privateKey: webcrypto.CryptoKey;
  readonly publicKeyBytes: Uint8Array;
}

function isCryptoKeyPair(value: unknown): value is webcrypto.CryptoKeyPair {
  return (
    typeof value === 'object' &&
    value !== null &&
    'privateKey' in value &&
    'publicKey' in value
  );
}

/** Generates a fresh X25519 key pair via Node.js WebCrypto. */
export async function generateX25519(): Promise<X25519KeyPair> {
  const generated: unknown = await subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
  if (!isCryptoKeyPair(generated)) {
    throw new Error('x25519: key generation did not return a CryptoKeyPair');
  }
  const pub = await subtle.exportKey('raw', generated.publicKey);
  return {
    privateKey: generated.privateKey,
    publicKeyBytes: new Uint8Array(pub),
  };
}

/** Computes an X25519 Diffie-Hellman shared secret while rejecting low-order points and all-zero outputs. */
export async function x25519DH(
  privateKey: webcrypto.CryptoKey,
  pubBytes: Uint8Array,
): Promise<Uint8Array> {
  if (pubBytes.length !== 32) {
    throw new Error('x25519: invalid pubkey length');
  }
  for (const point of LOW_ORDER_POINTS) {
    if (constantTimeEqual(pubBytes, point)) {
      throw new Error('x25519: low-order public key');
    }
  }
  const importedPub = await subtle.importKey(
    'raw',
    bufferSlice(pubBytes),
    { name: 'X25519' },
    false,
    [],
  );
  const shared = new Uint8Array(
    await subtle.deriveBits({ name: 'X25519', public: importedPub }, privateKey, 256),
  );
  if (constantTimeEqual(shared, new Uint8Array(32))) {
    throw new Error('x25519: all-zeros DH');
  }
  return shared;
}

/** Computes HMAC-SHA-256 using Node.js WebCrypto. */
export async function hmacSha256(keyBytes: Uint8Array, dataBytes: Uint8Array): Promise<Uint8Array> {
  const key = await subtle.importKey(
    'raw',
    bufferSlice(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await subtle.sign('HMAC', key, bufferSlice(dataBytes)));
}

/** Computes Noise 2-output HKDF-SHA-256 `(out1, out2)`. */
export async function hkdf2(
  chainingKey: Uint8Array,
  inputKeyMaterial: Uint8Array,
): Promise<readonly [Uint8Array, Uint8Array]> {
  const prk = await hmacSha256(chainingKey, inputKeyMaterial);
  const out1 = await hmacSha256(prk, new Uint8Array([1]));
  const out2 = await hmacSha256(prk, concatBytes(out1, new Uint8Array([2])));
  return [out1, out2];
}

/** Encodes a Noise AES-GCM 12-byte big-endian nonce (`4 zero bytes || 64-bit BE counter`). */
export function makeNoiseNonce(counter: number): Uint8Array {
  const buf = new Uint8Array(12);
  const view = new DataView(buf.buffer);
  view.setUint32(4, Math.floor(counter / 0x100000000), false);
  view.setUint32(8, counter >>> 0, false);
  return buf;
}

/** Noise AES-256-GCM cipher state with monotonically incrementing 64-bit nonces. */
export class NoiseCipherState {
  private encKey: webcrypto.CryptoKey | null = null;
  private decKey: webcrypto.CryptoKey | null = null;
  private keyInitialized = false;
  private nonce = 0;

  /** Initializes encryption and decryption AES-GCM keys and wipes the input key buffer. */
  async initializeKey(keyBytes: Uint8Array): Promise<void> {
    const raw = bufferSlice(keyBytes);
    const [encKey, decKey] = await Promise.all([
      subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']),
      subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']),
    ]);
    this.encKey = encKey;
    this.decKey = decKey;
    wipeBytes(keyBytes);
    this.keyInitialized = true;
    this.nonce = 0;
  }

  /** Returns `true` once a symmetric key has been installed. */
  hasKey(): boolean {
    return this.keyInitialized;
  }

  /** Encrypts `plaintext` with associated data `ad` (or returns plaintext unchanged before keying). */
  async encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
    if (!this.keyInitialized || this.encKey === null) {
      return plaintext;
    }
    const iv = makeNoiseNonce(this.nonce);
    this.nonce += 1;
    const ct = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: bufferSlice(iv),
        additionalData: bufferSlice(ad),
        tagLength: 128,
      },
      this.encKey,
      bufferSlice(plaintext),
    );
    return new Uint8Array(ct);
  }

  /** Decrypts `ciphertext` with associated data `ad` (or returns ciphertext unchanged before keying). */
  async decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
    if (!this.keyInitialized || this.decKey === null) {
      return ciphertext;
    }
    const iv = makeNoiseNonce(this.nonce);
    this.nonce += 1;
    const pt = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bufferSlice(iv),
        additionalData: bufferSlice(ad),
        tagLength: 128,
      },
      this.decKey,
      bufferSlice(ciphertext),
    );
    return new Uint8Array(pt);
  }
}

/** Noise symmetric handshake state for `Noise_XX_25519_AESGCM_SHA256`. */
export class NoiseSymmetricState {
  private hash: Uint8Array = new Uint8Array(32);
  private chainingKey: Uint8Array = new Uint8Array(32);
  private cipherState = new NoiseCipherState();

  /** Initializes protocol hash `h`, chaining key `ck`, and empty prologue mixHash. */
  async initialize(): Promise<void> {
    const protocolName = new TextEncoder().encode('Noise_XX_25519_AESGCM_SHA256');
    const initHash = new Uint8Array(32);
    initHash.set(protocolName);
    this.hash = initHash;
    this.chainingKey = new Uint8Array(this.hash);
    await this.mixHash(new Uint8Array(0));
  }

  /** Updates handshake hash `h = SHA-256(h || data)`. */
  async mixHash(data: Uint8Array): Promise<void> {
    this.hash = new Uint8Array(
      await subtle.digest('SHA-256', bufferSlice(concatBytes(this.hash, data))),
    );
  }

  /** Derives next `(ck, k)` via HKDF-2 and installs `k` in the cipher state. */
  async mixKey(inputKeyMaterial: Uint8Array): Promise<void> {
    const [newCk, tempK] = await hkdf2(this.chainingKey, inputKeyMaterial);
    this.chainingKey = newCk;
    this.cipherState = new NoiseCipherState();
    await this.cipherState.initializeKey(tempK);
  }

  /** Encrypts `plaintext` using current `h` as AD and mixes the ciphertext into `h`. */
  async encryptAndHash(plaintext: Uint8Array): Promise<Uint8Array> {
    const ciphertext = await this.cipherState.encryptWithAd(this.hash, plaintext);
    await this.mixHash(ciphertext);
    return ciphertext;
  }

  /** Decrypts `ciphertext` using current `h` as AD and mixes the ciphertext into `h`. */
  async decryptAndHash(ciphertext: Uint8Array): Promise<Uint8Array> {
    const plaintext = await this.cipherState.decryptWithAd(this.hash, ciphertext);
    await this.mixHash(ciphertext);
    return plaintext;
  }

  /** Splits the handshake state into two unidirectional transport cipher states `(c1, c2)`. */
  async split(): Promise<readonly [NoiseCipherState, NoiseCipherState]> {
    const [c1, c2] = await hkdf2(this.chainingKey, new Uint8Array(0));
    const cs1 = new NoiseCipherState();
    await cs1.initializeKey(c1);
    const cs2 = new NoiseCipherState();
    await cs2.initializeKey(c2);
    return [cs1, cs2];
  }

  /** Returns a copy of the current handshake transcript hash. */
  handshakeHash(): Uint8Array {
    return new Uint8Array(this.hash);
  }
}

/**
 * Initiator state machine for the `Noise_XX_25519_AESGCM_SHA256` 3-message handshake:
 * - `-> e`
 * - `<- e, ee, s, es`
 * - `-> s, se`
 */
export class NoiseXXInitiator {
  private readonly sym = new NoiseSymmetricState();
  private ephemeral: X25519KeyPair | null = null;
  private remoteEphemeral: Uint8Array | null = null;
  private remoteStatic: Uint8Array | null = null;
  private staticPair: X25519KeyPair | null = null;
  private phase = 0;

  /** Initializes symmetric state for message 1. */
  async initialize(): Promise<void> {
    await this.sym.initialize();
    this.phase = 1;
  }

  /** Writes Noise XX message 1 (`e` + optional payload). */
  async writeMessage1(payload: Uint8Array = new Uint8Array(0)): Promise<Uint8Array> {
    if (this.phase !== 1) {
      throw new Error('wrong phase for msg1');
    }
    this.ephemeral = await generateX25519();
    await this.sym.mixHash(this.ephemeral.publicKeyBytes);
    const ct = await this.sym.encryptAndHash(payload);
    this.phase = 2;
    return concatBytes(this.ephemeral.publicKeyBytes, ct);
  }

  /** Reads and authenticates Noise XX message 2 (`e, ee, s, es` + payload). */
  async readMessage2(msg2: Uint8Array): Promise<Uint8Array> {
    if (this.phase !== 2 || this.ephemeral === null) {
      throw new Error('wrong phase for msg2');
    }
    if (msg2.length < 96) {
      throw new Error(`msg2 too short: ${msg2.length}`);
    }
    let offset = 0;
    this.remoteEphemeral = new Uint8Array(msg2.subarray(offset, offset + 32));
    await this.sym.mixHash(this.remoteEphemeral);
    offset += 32;

    const ee = await x25519DH(this.ephemeral.privateKey, this.remoteEphemeral);
    await this.sym.mixKey(ee);

    this.remoteStatic = await this.sym.decryptAndHash(msg2.subarray(offset, offset + 48));
    offset += 48;

    const es = await x25519DH(this.ephemeral.privateKey, this.remoteStatic);
    await this.sym.mixKey(es);

    const payload = await this.sym.decryptAndHash(msg2.subarray(offset));
    this.phase = 3;
    return payload;
  }

  /** Writes Noise XX message 3 (`s, se` + optional payload). */
  async writeMessage3(payload: Uint8Array = new Uint8Array(0)): Promise<Uint8Array> {
    if (this.phase !== 3 || this.remoteEphemeral === null) {
      throw new Error('wrong phase for msg3');
    }
    this.staticPair = await generateX25519();
    const sEnc = await this.sym.encryptAndHash(this.staticPair.publicKeyBytes);
    const se = await x25519DH(this.staticPair.privateKey, this.remoteEphemeral);
    await this.sym.mixKey(se);
    const ct = await this.sym.encryptAndHash(payload);
    this.phase = 4;
    return concatBytes(sEnc, ct);
  }

  /** Splits completed handshake into `(sendCipher, recvCipher)`. */
  async split(): Promise<readonly [NoiseCipherState, NoiseCipherState]> {
    if (this.phase !== 4) {
      throw new Error('wrong phase for split');
    }
    this.phase = 5;
    return this.sym.split();
  }

  /** Returns a copy of the peer's authenticated static public key, or `null` before msg2. */
  remoteStaticPublicKey(): Uint8Array | null {
    return this.remoteStatic !== null ? new Uint8Array(this.remoteStatic) : null;
  }

  /** Returns a copy of the final handshake hash. */
  handshakeHash(): Uint8Array {
    return this.sym.handshakeHash();
  }
}

/** Generates `length` cryptographically secure random bytes via WebCrypto. */
export function randomNoiseBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  webcrypto.getRandomValues(bytes);
  return bytes;
}
