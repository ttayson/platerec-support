// Screenshot hosting Worker.
//   PUT /upload   (Authorization: Bearer <UPLOAD_KEY>, body = PNG or JPEG)  ->  { "url": "https://.../<id>.png|jpg" }
//   GET /<id>.png|jpg                                                ->  the image (public, unguessable id)

const MAX_BYTES = 25 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const KEY_PATTERN = /^[A-Za-z0-9]{12}\.(png|jpg)$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// Compares two strings without leaking where they differ
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

// 12 random chars from a 62-letter alphabet (~71 bits): not guessable
function randomId(length = 12) {
  const bytes = new Uint8Array(length);
  let id = "";
  while (id.length < length) {
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b < 248 && id.length < length) id += ID_ALPHABET[b % 62]; // 248 = 4 * 62, avoids modulo bias
    }
  }
  return id;
}

async function handleUpload(request, env, url) {
  const auth = request.headers.get("authorization") ?? "";
  if (!env.UPLOAD_KEY || !safeEqual(auth, `Bearer ${env.UPLOAD_KEY}`)) {
    return json({ error: "unauthorized" }, 401);
  }

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES) return json({ error: "file too large" }, 413);

  const body = await request.arrayBuffer();
  if (body.byteLength === 0) return json({ error: "empty body" }, 400);
  if (body.byteLength > MAX_BYTES) return json({ error: "file too large" }, 413);

  const head = new Uint8Array(body, 0, Math.min(8, body.byteLength));
  const isPng = PNG_SIGNATURE.every((b, i) => head[i] === b);
  const isJpeg = JPEG_SIGNATURE.every((b, i) => head[i] === b);
  if (!isPng && !isJpeg) {
    return json({ error: "only PNG or JPEG images are accepted" }, 415);
  }

  const key = `${randomId()}.${isPng ? "png" : "jpg"}`;
  await env.BUCKET.put(key, body, {
    httpMetadata: {
      contentType: isPng ? "image/png" : "image/jpeg",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });

  return json({ url: `${url.origin}/${key}` }, 201);
}

async function handleRead(request, env, url) {
  const key = url.pathname.slice(1);
  if (!KEY_PATTERN.test(key)) return new Response("Not found", { status: 404 });

  const object = await env.BUCKET.get(key);
  if (!object) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex");
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "PUT" && url.pathname === "/upload") {
      return handleUpload(request, env, url);
    }
    if (request.method === "GET" || request.method === "HEAD") {
      return handleRead(request, env, url);
    }
    return new Response("Method not allowed", { status: 405 });
  },
};
