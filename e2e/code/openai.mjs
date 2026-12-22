// The only "internet" the helper tree can reach: a loopback proxy that answers for
// auth.openai.com (ChatGPT sign-in) and api.openai.com (the model list), and refuses the rest.
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";

const ISSUER = "https://auth.openai.com";
const HOSTS = new Set(["auth.openai.com", "api.openai.com"]);
const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const listen = (server) => new Promise((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", () => done(server.address().port)));
const model = (slug, name) => ({
  slug, display_name: name, visibility: "list", default_reasoning_level: "medium",
  supported_reasoning_levels: ["low", "medium", "high"].map((effort) => ({ effort, description: effort })),
});

export const startOpenAI = async ({ tls, email, log }) => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const codes = new Map();
  const sockets = new Set();

  const idToken = ({ clientId, nonce }) => {
    const now = Math.floor(Date.now() / 1000);
    const body = encode({ alg: "RS256", kid: "rig", typ: "JWT" }) + "." +
      encode({ iss: ISSUER, aud: clientId, sub: "rig-subject", email, nonce, iat: now, exp: now + 3600 });
    return body + "." + createSign("RSA-SHA256").update(body).sign(privateKey).toString("base64url");
  };

  const token = (form) => {
    if (form.get("grant_type") === "authorization_code") {
      const grant = codes.get(form.get("code"));
      codes.delete(form.get("code"));
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!grant || challenge !== grant.challenge || form.get("redirect_uri") !== grant.redirect) return [400, { error: "invalid_grant" }];
      return [200, { ...tokens(), id_token: idToken(grant) }];
    }
    return form.get("grant_type") === "refresh_token" ? [200, tokens()] : [400, { error: "unsupported_grant_type" }];
  };
  const tokens = () => ({
    access_token: "synthetic-access-" + randomBytes(8).toString("hex"), refresh_token: "synthetic-refresh-" + randomBytes(8).toString("hex"),
    token_type: "Bearer", expires_in: 30 * 24 * 3600,
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
  });

  const answer = (host, path, form) => {
    switch (host + path) {
      case "auth.openai.com/.well-known/openid-configuration":
        return [200, {
          issuer: ISSUER, authorization_endpoint: ISSUER + "/oauth/authorize", token_endpoint: ISSUER + "/oauth/token",
          jwks_uri: ISSUER + "/.well-known/jwks.json", revocation_endpoint: ISSUER + "/oauth/revoke",
        }];
      case "auth.openai.com/.well-known/jwks.json":
        return [200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "rig", alg: "RS256", use: "sig" }] }];
      case "auth.openai.com/oauth/token":
        return token(form);
      case "auth.openai.com/oauth/revoke":
        return [200, {}];
      case "api.openai.com/v1/models":
        return [200, { models: [model("gpt-6-sol", "GPT-6 Sol"), model("gpt-6-luna", "GPT-6 Luna")] }];
      default:
        return [404, { error: "not_found" }];
    }
  };

  const secure = createHttps({ key: readFileSync(join(tls, "server.key")), cert: readFileSync(join(tls, "server.crt")) }, async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const host = request.headers.host?.split(":")[0];
    const { pathname } = new URL(request.url, ISSUER);
    const [status, reply] = answer(host, pathname, new URLSearchParams(body));
    log("openai " + request.method + " " + host + pathname + " " + status);
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
  });
  const securePort = await listen(secure);

  const proxy = createHttp((request, response) => {
    log("refused " + request.method + " " + request.url);
    response.writeHead(403).end();
  });
  proxy.on("connect", (request, socket, head) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => {});
    if (!HOSTS.has(request.url.split(":")[0]) || !request.url.endsWith(":443")) {
      log("refused CONNECT " + request.url);
      return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const upstream = connect(securePort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });

  const visit = async (url) => {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    return { url: String(url), status: response.status, text };
  };

  return {
    url: "http://127.0.0.1:" + (await listen(proxy)),
    /** What the person's browser does with the sign-in page: approve or decline, then follow the redirects. */
    async browse(link, { deny = false } = {}) {
      const asked = new URL(link).searchParams;
      const back = new URL(asked.get("redirect_uri"));
      if (deny) back.searchParams.set("error", "access_denied");
      else {
        const code = randomBytes(16).toString("hex");
        const clientId = asked.get("client_id").startsWith("oaiapp_") ? asked.get("client_id") : "oaiapp_rig";
        codes.set(code, { clientId, nonce: asked.get("nonce"), challenge: asked.get("code_challenge"), redirect: asked.get("redirect_uri") });
        back.searchParams.set("code", code);
        back.searchParams.set("client_id", clientId);
      }
      back.searchParams.set("state", asked.get("state"));
      const callback = await visit(back);
      const next = /http-equiv="refresh" content="\d+;url=([^"]+)"/.exec(callback.text)?.[1]?.replaceAll("&amp;", "&");
      return { ...callback, title: /<h1>([^<]*)/.exec(callback.text)?.[1], next: next && (await visit(next).catch((error) => ({ url: next, error: error.message }))) };
    },
    close() {
      for (const socket of sockets) socket.destroy();
      for (const server of [proxy, secure]) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
};
