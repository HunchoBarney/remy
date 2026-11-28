import { useEffect, useState } from "react";

/** The page's place: a tab and its filters, kept in the hash (#requests?app=Spotify) so a row can link anywhere. */
export interface Route {
  tab: string;
  params: URLSearchParams;
}

const read = (): Route => {
  const [tab, query = ""] = location.hash.slice(1).split("?");
  return { tab: tab || "overview", params: new URLSearchParams(query) };
};

export function go(tab: string, params: Record<string, string | undefined> = {}) {
  const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1])).toString();
  location.hash = query ? `${tab}?${query}` : tab;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const sync = () => setRoute(read());
    addEventListener("hashchange", sync);
    return () => removeEventListener("hashchange", sync);
  }, []);
  return route;
}
