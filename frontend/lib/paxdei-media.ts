const API_URL =
  process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:5000/api";
const API_ORIGIN = API_URL.replace(/\/api\/?$/, "");
const GAMING_TOOLS_IMAGE_BASE = "https://cdn-hosted.gaming.tools/paxdei";

export function resolvePaxDeiImageUrl(url?: string | null): string {
  const raw = url?.trim() ?? "";
  if (!raw) return "";

  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("//")) return `https:${raw}`;

  const path = raw.replace(/^\/+/, "");
  if (path.startsWith("uploads/shop-items/")) {
    return `${API_ORIGIN}/${path}`;
  }

  return `${GAMING_TOOLS_IMAGE_BASE}/${path}`;
}

export function resolveShopItemImageUrl(
  url?: string | null,
  paxDeiItemId?: string | null,
): string {
  if (paxDeiItemId) return resolvePaxDeiImageUrl(url);

  const raw = url?.trim() ?? "";
  if (!raw || /^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("//")) return `https:${raw}`;

  const path = raw.replace(/^\/+/, "");
  if (path.startsWith("uploads/shop-items/")) {
    return `${API_ORIGIN}/${path}`;
  }

  return raw.startsWith("/") ? raw : `/${path}`;
}
