#!/usr/bin/env node
/**
 * Zero-dependency Chrome CRX3 Packer & Key Manager.
 *
 * Implements the official Chromium CRX3 binary format (components/crx_file/crx3.proto):
 *   - Magic: "Cr24" (4 bytes)
 *   - Version: 3 (uint32 LE)
 *   - Header size (uint32 LE)
 *   - CrxFileHeader protobuf (field 2 = sha256_with_rsa AsymmetricKeyProof, field 10000 = signed_header_data)
 *   - Raw ZIP archive bytes
 *
 * Usage:
 *   node scripts/pack-crx3.mjs --init-key certs/ghostpilot-extension.pem
 *   node scripts/pack-crx3.mjs --zip release/ghostpilot-extension.zip --key certs/ghostpilot-extension.pem --out release/ghostpilot-extension.crx
 *   node scripts/pack-crx3.mjs --verify release/ghostpilot-extension.crx
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CRX3_MAGIC = Buffer.from("Cr24", "ascii");
const CRX3_SIGNED_DATA_PREFIX = Buffer.from("CRX3 SignedData\x00", "ascii");

function encodeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNumber, data) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(data.length);
  return Buffer.concat([tag, len, data]);
}

export function deriveCrxIdAndExtensionId(publicKeyDer) {
  const digest = crypto.createHash("sha256").update(publicKeyDer).digest();
  const crxId = digest.subarray(0, 16);
  let extensionId = "";
  for (const b of crxId) {
    extensionId += String.fromCharCode(97 + ((b >> 4) & 0x0f), 97 + (b & 0x0f));
  }
  return { crxId, extensionId };
}

export function loadKeyMaterial(pemPath) {
  const pem = fs.readFileSync(pemPath, "utf8");
  const privateKey = crypto.createPrivateKey(pem);
  const publicKey = crypto.createPublicKey(privateKey);
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" });
  const publicKeyBase64 = publicKeyDer.toString("base64");
  const { crxId, extensionId } = deriveCrxIdAndExtensionId(publicKeyDer);
  return { privateKey, publicKey, publicKeyDer, publicKeyBase64, crxId, extensionId };
}

export function initKey(pemPath) {
  const absPath = path.resolve(pemPath);
  if (!fs.existsSync(absPath)) {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicExponent: 0x10001,
    });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    fs.writeFileSync(absPath, pem, { encoding: "utf8", mode: 0o600 });
  }
  const info = loadKeyMaterial(absPath);
  return {
    pemPath: absPath,
    extensionId: info.extensionId,
    manifestKey: info.publicKeyBase64,
  };
}

export function packCrx3(zipPath, pemPath, outPath) {
  const zipBytes = fs.readFileSync(zipPath);
  const { privateKey, publicKeyDer, crxId, extensionId } = loadKeyMaterial(pemPath);

  // SignedData { bytes crx_id = 1; }
  const signedHeaderData = encodeLengthDelimited(1, crxId);

  // Build exact signature input per Chromium crx3 spec:
  // "CRX3 SignedData\x00" || uint32LE(signedHeaderData.length) || signedHeaderData || zipBytes
  const signedHeaderLenBuf = Buffer.alloc(4);
  signedHeaderLenBuf.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(CRX3_SIGNED_DATA_PREFIX);
  signer.update(signedHeaderLenBuf);
  signer.update(signedHeaderData);
  signer.update(zipBytes);
  const signature = signer.sign(privateKey);

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const proof = Buffer.concat([
    encodeLengthDelimited(1, publicKeyDer),
    encodeLengthDelimited(2, signature),
  ]);

  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
  const headerBytes = Buffer.concat([
    encodeLengthDelimited(2, proof),
    encodeLengthDelimited(10000, signedHeaderData),
  ]);

  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(3, 0);
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(headerBytes.length, 0);

  const crxBytes = Buffer.concat([
    CRX3_MAGIC,
    versionBuf,
    headerLenBuf,
    headerBytes,
    zipBytes,
  ]);

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, crxBytes);

  // Immediately verify the written CRX3 file
  const verified = verifyCrx3(outPath);
  if (!verified.valid || verified.extensionId !== extensionId) {
    throw new Error(`CRX3 self-verification failed for ${outPath}`);
  }

  return {
    outPath: path.resolve(outPath),
    sizeBytes: crxBytes.length,
    extensionId,
    valid: true,
  };
}

function readVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: pos };
    }
    shift += 7;
    if (shift > 35) throw new Error("varint overflow");
  }
  throw new Error("truncated varint");
}

function parseLengthDelimitedFields(buf) {
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    if (wireType !== 2) {
      throw new Error(`unexpected protobuf wire type ${wireType} on field ${fieldNumber}`);
    }
    const len = readVarint(buf, tag.nextOffset);
    const start = len.nextOffset;
    const end = start + len.value;
    if (end > buf.length) throw new Error("truncated length-delimited field");
    fields.push({ fieldNumber, data: buf.subarray(start, end) });
    offset = end;
  }
  return fields;
}

export function verifyCrx3(crxPath) {
  const buf = fs.readFileSync(crxPath);
  if (buf.length < 12) throw new Error("CRX3 file too short");
  if (!buf.subarray(0, 4).equals(CRX3_MAGIC)) throw new Error("invalid CRX magic");
  const version = buf.readUInt32LE(4);
  if (version !== 3) throw new Error(`expected CRX version 3, got ${version}`);
  const headerLen = buf.readUInt32LE(8);
  const headerBytes = buf.subarray(12, 12 + headerLen);
  const zipBytes = buf.subarray(12 + headerLen);
  if (zipBytes.length < 4 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) {
    throw new Error("CRX3 payload is not a valid ZIP archive");
  }

  const headerFields = parseLengthDelimitedFields(headerBytes);
  const proofField = headerFields.find((f) => f.fieldNumber === 2);
  const signedDataField = headerFields.find((f) => f.fieldNumber === 10000);
  if (!proofField || !signedDataField) {
    throw new Error("CRX3 header missing sha256_with_rsa proof or signed_header_data");
  }

  const proofFields = parseLengthDelimitedFields(proofField.data);
  const pubKeyDer = proofFields.find((f) => f.fieldNumber === 1)?.data;
  const sig = proofFields.find((f) => f.fieldNumber === 2)?.data;
  if (!pubKeyDer || !sig) throw new Error("AsymmetricKeyProof missing public_key or signature");

  const signedFields = parseLengthDelimitedFields(signedDataField.data);
  const crxId = signedFields.find((f) => f.fieldNumber === 1)?.data;
  const derived = deriveCrxIdAndExtensionId(pubKeyDer);
  if (!crxId || !crxId.equals(derived.crxId)) {
    throw new Error("CRX3 crx_id mismatch with public key");
  }

  const signedHeaderLenBuf = Buffer.alloc(4);
  signedHeaderLenBuf.writeUInt32LE(signedDataField.data.length, 0);

  const pubKeyObj = crypto.createPublicKey({ key: pubKeyDer, format: "der", type: "spki" });
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(CRX3_SIGNED_DATA_PREFIX);
  verifier.update(signedHeaderLenBuf);
  verifier.update(signedDataField.data);
  verifier.update(zipBytes);
  const valid = verifier.verify(pubKeyObj, sig);

  return {
    valid,
    version,
    extensionId: derived.extensionId,
    headerBytes: headerLen,
    zipBytes: zipBytes.length,
    totalBytes: buf.length,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[k] = next;
        i++;
      } else {
        args[k] = true;
      }
    }
  }
  return args;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("pack-crx3.mjs")) {
  const args = parseArgs(process.argv.slice(2));
  if (args["init-key"]) {
    const res = initKey(String(args["init-key"]));
    console.log(JSON.stringify(res, null, 2));
  } else if (args["verify"]) {
    const res = verifyCrx3(String(args["verify"]));
    console.log(JSON.stringify(res, null, 2));
    if (!res.valid) process.exit(1);
  } else if (args["zip"] && args["key"] && args["out"]) {
    const res = packCrx3(String(args["zip"]), String(args["key"]), String(args["out"]));
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error("Usage:\n  pack-crx3.mjs --init-key <pem>\n  pack-crx3.mjs --zip <zip> --key <pem> --out <crx>\n  pack-crx3.mjs --verify <crx>");
    process.exit(1);
  }
}
