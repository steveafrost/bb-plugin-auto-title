/** Shared by the server and the Settings page, so both reject the same URLs. */
export const ENDPOINT_ERROR = "Enter an HTTPS chat completions URL (HTTP is allowed only on localhost) without credentials, query, or fragment";

export function endpoint(value: string): URL {
  try {
    const url = new URL(value.trim());
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.hash || url.search || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) throw new Error();
    return url;
  } catch { throw new Error(ENDPOINT_ERROR); }
}
