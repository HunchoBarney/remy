// Serves the R2 bucket remy-updates at the site root: appcast.xml (the
// Sparkle feed every Mac build asks), the Remy-<version>-<build>.dmg archives
// it lists, and /Remy.dmg, a redirect to the newest of them for download
// links. For Windows: windows/latest.json (the signed release record Remy for
// Windows checks), the windows/RemySetup-<version>.exe installers, and
// /RemySetup.exe, a redirect to the one latest.json names.
const ARCHIVE = /^Remy-[0-9][0-9A-Za-z.-]*\.dmg$/;
const INSTALLER = /^windows\/RemySetup-[0-9][0-9A-Za-z.-]*\.exe$/;

export async function onRequest({ request, env, next }) {
  const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
  const served = key === "appcast.xml" || ARCHIVE.test(key) || key === "windows/latest.json" || INSTALLER.test(key);
  if (key !== "Remy.dmg" && key !== "RemySetup.exe" && !served) return next();
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  if (key === "Remy.dmg") {
    const feed = await env.UPDATES.get("appcast.xml");
    const newest = feed && (await feed.text()).match(/<enclosure\b[^>]*\burl="[^"]*\/(Remy-[^"/]+\.dmg)"/);
    if (!newest) return notPublished();
    return new Response(null, { status: 302, headers: { Location: "/" + newest[1], "Cache-Control": "no-store" } });
  }

  if (key === "RemySetup.exe") {
    const record = await env.UPDATES.get("windows/latest.json");
    let name = null;
    try {
      name = "windows/" + new URL((await record.json()).url).pathname.split("/").pop();
    } catch {}
    if (!name || !INSTALLER.test(name)) return notPublished();
    return new Response(null, { status: 302, headers: { Location: "/" + name, "Cache-Control": "no-store" } });
  }

  const object = request.method === "HEAD"
    ? await env.UPDATES.head(key)
    : await env.UPDATES.get(key, { range: request.headers });
  if (!object) return new Response("Not found.\n", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  if (key.endsWith(".dmg") || key.endsWith(".exe")) {
    headers.set("Content-Disposition", 'attachment; filename="' + key.split("/").pop() + '"');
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

function notPublished() {
  return new Response("Remy isn't published yet.\n", { status: 404, headers: { "Cache-Control": "no-store" } });
}
