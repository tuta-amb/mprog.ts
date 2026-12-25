/** Private compiler-to-mapper transport. Ordinary authored text is never a plan. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { SpanMapKind } from "typescript/ast";
import type { SourceSegment, Transform } from "./mapper.ts";

const capability = "MPROG_INTERNAL_AUTHOR_PEER_KEY";
const marker = "\n/*@mprog/author-peer/v1:";
const maxPayload = 2 * 1024 * 1024;
const tagLength = 43; // base64url of one SHA-256 authentication tag

export function peerKey() {
  return randomBytes(32);
}

/** The TS sync API spawns its process at construction. Never use the caller's
 * environment key; restore it before running any project code. */
export function launchNative<T>(key: Buffer | undefined, launch: () => T): T {
  const old = process.env[capability];
  if (key) {
    process.env[capability] = key.toString("hex");
  } else {
    delete process.env[capability];
  }
  try {
    return launch();
  } finally {
    if (old === undefined) {
      delete process.env[capability];
    } else {
      process.env[capability] = old;
    }
  }
}
export function mapperKey() {
  const value = process.env[capability];
  return value?.length === 64 && /^[0-9a-f]+$/u.test(value) ? Buffer.from(value, "hex") : undefined;
}
export interface PeerInsertion {
  readonly at: number;
  readonly text: string;
}
export const textDigest = (text: string) =>
  createHash("sha256").update(text, "utf16le").digest("hex");

interface Target {
  readonly config: string;
  readonly file: string;
  readonly supplement: string;
}
interface Envelope extends Target {
  readonly index: 0;
  readonly original: string;
  readonly canonical: string;
  readonly implementation: string;
  readonly annotations: readonly PeerInsertion[];
}
export function insertionPlan(source: string, annotations: readonly PeerInsertion[]) {
  if (!annotations.length || annotations.length > 4096) {
    throw new Error("Unsupported author-peer annotation count");
  }
  let last = 0;
  let added = 0;
  const rows = annotations.map(({ at, text }) => {
    if (!Number.isSafeInteger(at) || at < last || at > source.length || !text.trim()) {
      throw new Error("Invalid author-peer annotation or insertion order");
    }
    const start = at + added;
    added += text.length;
    if (added > maxPayload / 8) {
      throw new Error("Author-peer annotations exceed the proof budget");
    }
    last = at;
    return { at, text, start, end: at + added };
  });
  const after = (n: number) => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (rows[mid].at <= n) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };
  const move = (n: number) => {
    const last = rows[after(n) - 1];
    return last ? n + last.end - last.at : n;
  };
  let pos = 0;
  const pieces = rows.map((row) => {
    const part = source.slice(pos, row.at) + row.text;
    pos = row.at;
    return part;
  });
  function mappings(segments: readonly SourceSegment[]) {
    const result: SourceSegment[] = [];
    for (const seg of segments) {
      const [v, length, s, size, kind, features] = seg;
      // JSON-RPC must omit the optional mask, not serialize undefined as
      // null (which the native host normalizes to no features).
      const add = (start: number, len: number, original: number, originalSize: number) => {
        const copy: SourceSegment = [start, len, original, originalSize, kind];
        if (features !== undefined) {
          copy.push(features);
        }
        result.push(copy);
      };
      const end = v + length;
      let at = v;
      let i = after(v);
      if (rows[i]?.at < end) {
        if (kind !== SpanMapKind.Verbatim || length !== size) {
          throw new Error("Author-peer annotation crosses a non-verbatim native mapping");
        }
        for (; i < rows.length && rows[i].at < end; i++) {
          const next = rows[i].at;
          if (next > at) {
            add(move(at), next - at, s + at - v, next - at);
          }
          at = next;
        }
      }
      add(move(at), end - at, s + at - v, at === v ? size : end - at);
    }
    return result;
  }
  return { text: pieces.join("") + source.slice(pos), rows, move, mappings };
}

export function sealAuthorPeer(
  key: Buffer,
  target: Target,
  original: string,
  canonical: string,
  impl: string,
  annotations: readonly PeerInsertion[],
) {
  const payload: Envelope = {
    ...target,
    index: 0,
    original: textDigest(original),
    canonical: textDigest(canonical),
    implementation: textDigest(impl),
    annotations,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  if (body.length > maxPayload) {
    throw new Error("Author-peer envelope exceeds the proof budget");
  }
  return original + marker + body + "." + signature(key, body).toString("base64url") + "*/";
}
function signature(key: Buffer, body: string) {
  return createHmac("sha256", key).update(marker).update(body).digest();
}
/** Authentication is checked before parsing any envelope. A marker in ordinary
 * source, a stale revision or another project's plan cannot enable the path. */
export function privateTransform(
  key: Buffer | undefined,
  config: string,
  file: string,
  content: string,
  transform: (s: string) => Transform,
): Transform {
  if (key && content.endsWith("*/")) {
    const at = content.lastIndexOf(marker);
    const dot = content.length - "*/".length - tagLength - 1;
    if (
      at >= 0 &&
      dot > at + marker.length &&
      dot - at <= maxPayload + marker.length &&
      content[dot] === "."
    ) {
      const body = content.slice(at + marker.length, dot);
      const sig = content.slice(dot + 1, -2);
      if (
        /^[A-Za-z0-9_-]{43}$/u.test(sig) &&
        timingSafeEqual(signature(key, body), Buffer.from(sig, "base64url"))
      ) {
        const input: Envelope = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
        const original = content.slice(0, at);
        if (
          input.config === config &&
          input.file === file &&
          input.index === 0 &&
          input.original === textDigest(original)
        ) {
          const base = transform(original);
          const impl = base.supplemental?.[0];
          // The native host, not the mapper, assigns and validates the genuine
          // supplemental path after this one-supplement transform.
          if (
            base.supplemental?.length === 1 &&
            impl &&
            input.canonical === textDigest(base.text) &&
            input.implementation === textDigest(impl.text)
          ) {
            const plan = insertionPlan(impl.text, input.annotations);
            return {
              ...base,
              supplemental: [{ ...impl, text: plan.text, mappings: plan.mappings(impl.mappings) }],
            };
          }
        }
      }
    }
  }
  return transform(content);
}
