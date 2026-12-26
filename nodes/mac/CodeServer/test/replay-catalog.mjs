const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== "https://api.openai.com/v1/models") return original(input, init);
  const request = new Request(input, init);
  if (request.method !== "GET" || request.headers.get("authorization") !== "Bearer synthetic-replay-access-token-not-a-secret") return new Response(null, { status: 401 });
  if (process.env.FAKE_CODEX_CATALOG === "refused") return new Response(null, { status: 403 });
  return Response.json({ models: ["gpt-6.3-astra", "replay-small", "gpt-6-sol", "gpt-6-luna"].map((slug) => ({
    slug,
    display_name: slug,
    visibility: "list",
    ...(slug === "replay-small" ? {
      default_reasoning_level: "medium",
      supported_reasoning_levels: ["low", "medium", "high"].map((effort) => ({ effort })),
    } : {}),
  })) });
};
