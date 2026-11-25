// Serves the R2 bucket remy-updates at the site root: appcast.xml (the
// Sparkle feed every build asks), the Remy-<version>-<build>.dmg archives it
// lists, and /Remy.dmg, a redirect to the newest of them for download links.
const ARCHIVE = /^Remy-[0-9][0-9A-Za-z.-]*\.dmg$/;

export async function onRequest({ request, env, next }) {
  const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
  if (key !== "Remy.dmg" && key !== "appcast.xml" && !ARCHIVE.test(key)) return next();
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  if (key === "Remy.dmg") {
    const feed = await env.UPDATES.get("appcast.xml");
    const newest = feed && (await feed.text()).match(/<enclosure\b[^>]*\burl="[^"]*\/(Remy-[^"/]+\.dmg)"/);
    if (!newest) return new Response("Remy isn't published yet.\n", { status: 404, headers: { "Cache-Control": "no-store" } });
    return new Response(null, { status: 302, headers: { Location: "/" + newest[1], "Cache-Control": "no-store" } });
  }

  const object = request.method === "HEAD"
    ? await env.UPDATES.head(key)
    : await env.UPDATES.get(key, { range: request.headers });
  if (!object) return new Response("Not found.\n", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  if (key.endsWith(".dmg")) {
    headers.set("Content-Disposition", 'attachment; filename="' + key + '"');
    if (!headers.has("Cache-Control")) headers.set("Cache-Control", "public, max-age=86400");
  }
  if (request.method === "HEAD") {
    headers.set("Content-Length", String(object.size));
    return new Response(null, { headers });
  }
  const range = object.range;
  if (request.headers.has("Range") && range) {
    const offset = "suffix" in range ? object.size - range.suffix : range.offset ?? 0;
    const length = range.length ?? object.size - offset;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    return new Response(object.body, { status: 206, headers });
  }
  return new Response(object.body, { headers });
}
