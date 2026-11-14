import { paxDeiItemsRepository } from "./paxdei.items.repository";
import { paxDeiFactionCatalogService } from "./paxdei.faction-catalog.service";
import { withPaxDeiItemSyncLock } from "./paxdei.item-sync-coordinator";
import {
  PaxDeiItemData,
  PaxDeiItemLocalizedNames,
  PaxDeiItemSearchParams,
} from "./paxdei.items.types";

const GAMING_TOOLS_ITEMS_URL =
  "https://data-cdn.gaming.tools/paxdei/market/items.json";
const GAMING_TOOLS_BASE_URL = "https://paxdei.gaming.tools";
const GAMING_TOOLS_ITEM_HOST = "paxdei.gaming.tools";
const GAMING_TOOLS_ITEM_CATEGORIES = new Set([
  "armor",
  "buildingprops",
  "consumables",
  "food",
  "items",
  "materials",
  "mounts",
  "projectiles",
  "props",
  "shields",
  "tools",
  "wearables",
  "weapons",
]);

export type PaxDeiItemDetailsSyncStage =
  | "mongodb-read"
  | "gaming-tools-network"
  | "gaming-tools-redirect"
  | "gaming-tools-http"
  | "gaming-tools-response"
  | "gaming-tools-parse"
  | "mongodb-write";

export class PaxDeiItemDetailsSyncError extends Error {
  constructor(
    message: string,
    readonly stage: PaxDeiItemDetailsSyncStage,
    readonly upstreamStatus?: number,
    readonly causeName?: string,
    readonly causeCode?: string,
    readonly causeMessage?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "PaxDeiItemDetailsSyncError";
  }
}

function errorCauseDetails(error: unknown) {
  if (!error || typeof error !== "object") return {};

  const record = error as {
    cause?: unknown;
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  const cause =
    record.cause && typeof record.cause === "object"
      ? (record.cause as { code?: unknown; name?: unknown; message?: unknown })
      : record;

  return {
    causeName: typeof cause.name === "string" ? cause.name : undefined,
    causeCode: typeof cause.code === "string" ? cause.code : undefined,
    causeMessage:
      typeof cause.message === "string" ? cause.message : undefined,
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isValidTier(value: unknown): boolean {
  const tier = typeof value === "number" ? value : typeof value === "string" && /^[1-5]$/.test(value) ? Number(value) : Number.NaN;
  return Number.isInteger(tier) && tier >= 1 && tier <= 5;
}

function localized(value: unknown): PaxDeiItemLocalizedNames {
  if (!value || typeof value !== "object") return {};

  const source = value as Record<string, unknown>;
  const result: PaxDeiItemLocalizedNames = {};

  for (const [key, raw] of Object.entries(source)) {
    const value = text(raw);
    if (!value) continue;

    const normalizedKey = key.trim().toLowerCase().split(/[-_]/)[0];
    if (normalizedKey) result[normalizedKey] = value;
    if (normalizedKey !== key) result[key] = value;
  }

  return result;
}

function pickNames(raw: Record<string, unknown>): PaxDeiItemLocalizedNames {
  const candidates = [
    raw.name,
    raw.names,
    raw.localized_names,
    raw.localizedNames,
    raw.name_localized,
  ];

  for (const candidate of candidates) {
    const value = localized(candidate);
    if (Object.keys(value).length) return value;
  }

  const result: PaxDeiItemLocalizedNames = {};
  for (const lang of ["en", "fr", "de", "es", "pl"]) {
    const value =
      text(raw[`name_${lang}`]) || text(raw[`name${lang.toUpperCase()}`]);
    if (value) result[lang] = value;
  }

  return result;
}

function pickName(raw: Record<string, unknown>, names: PaxDeiItemLocalizedNames): string {
  return (
    names.fr ||
    names.en ||
    text(raw.display_name) ||
    text(raw.displayName) ||
    Object.values(names).find(Boolean) ||
    "Objet Pax Dei"
  );
}

function pickImage(raw: Record<string, unknown>): string {
  const imageUrl = [
    text(raw.iconPath),
    text(raw.icon_path),
    text(raw.icon_url),
    text(raw.iconUrl),
    text(raw.image_url),
    text(raw.imageUrl),
    text(raw.icon),
  ].find(Boolean) || "";

  if (imageUrl.startsWith("https://gtcdn.info/")) {
    return imageUrl.replace(
      "https://gtcdn.info/",
      "https://cdn-hosted.gaming.tools/",
    );
  }

  return imageUrl;
}

function categoryForItemId(itemId: string): string {
  if (/^item_(raw_)?material_/i.test(itemId)) return "materials";
  if (/^item_(weapon|wieldable)_/i.test(itemId)) return "weapons";
  if (/^item_(armor|wearable)_/i.test(itemId)) return "armor";
  if (/^item_tool_/i.test(itemId)) return "tools";
  if (/^item_food_/i.test(itemId)) return "food";
  if (/^item_consumable_/i.test(itemId)) return "consumables";
  if (/^wearable_leather_saddle_/i.test(itemId)) return "mounts";
  if (/^wearable_chest_starter_/i.test(itemId)) return "wearables";
  if (/^wearable_/i.test(itemId)) return "armor";
  if (/^wieldable_offhand_shield_/i.test(itemId)) return "shields";
  if (/^wieldable_tool_/i.test(itemId)) return "tools";
  if (/^wieldable_/i.test(itemId)) return "weapons";
  if (/^activatable_/i.test(itemId)) return "consumables";
  if (/^projectile_/i.test(itemId)) return "projectiles";
  if (/^building_prop_tableware_/i.test(itemId)) return "buildingprops";
  if (/^building_prop_/i.test(itemId)) return "props";
  return "items";
}

function externalUrlForItem(itemId: string): string {
  return `${GAMING_TOOLS_BASE_URL}/fr/${categoryForItemId(itemId)}/${encodeURIComponent(itemId)}`;
}

function validatedGamingToolsItemUrl(
  value: unknown,
  itemId: string,
): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname !== GAMING_TOOLS_ITEM_HOST ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return undefined;
  }

  let segments: string[];
  try {
    segments = url.pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }

  const [category, pathItemId] =
    segments.length === 2
      ? [segments[0], segments[1]]
      : segments.length === 3 && segments[0].toLowerCase() === "fr"
        ? [segments[1], segments[2]]
        : [];

  if (
    !category ||
    !GAMING_TOOLS_ITEM_CATEGORIES.has(category.toLowerCase()) ||
    pathItemId !== itemId
  ) {
    return undefined;
  }

  return url.toString();
}

function normalizeExternalItem(itemId: string, rawValue: unknown): PaxDeiItemData {
  const raw =
    rawValue && typeof rawValue === "object"
      ? (rawValue as Record<string, unknown>)
      : {};

  const normalizedItemId = String(itemId).trim();
  const names = pickNames(raw);

  return {
    itemId: normalizedItemId,
    name: pickName(raw, names),
    names,
    imageUrl: pickImage(raw),
    externalUrl: externalUrlForItem(normalizedItemId),
    source: "gaming.tools",
    syncedAt: new Date(),
    metadata: raw,
  };
}

async function fetchExternalItems(): Promise<PaxDeiItemData[]> {
  const response = await fetch(GAMING_TOOLS_ITEMS_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Gaming.Tools a répondu HTTP ${response.status}.`);
  }

  const payload: unknown = await response.json();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Réponse items.json de Gaming.Tools invalide.");
  }

  return Object.entries(payload as Record<string, unknown>)
    .map(([itemId, raw]) => normalizeExternalItem(itemId, raw))
    .filter((item) => item.itemId && item.name);
}

function decodeHtml(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(x?[0-9a-f]+);/gi, (_, rawCode: string) => {
      const code = rawCode.toLowerCase().startsWith("x")
        ? Number.parseInt(rawCode.slice(1), 16)
        : Number.parseInt(rawCode, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function metaContent(html: string, property: string): string {
  const escaped = property.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(
      `<meta[^>]+property=["']${escaped}["'][^>]+content=["']([\\s\\S]*?)["'][^>]*>`,
      "i",
    ),
    new RegExp(
      `<meta[^>]+content=["']([\\s\\S]*?)["'][^>]+property=["']${escaped}["'][^>]*>`,
      "i",
    ),
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return decodeHtml(match[1].trim());
  }

  return "";
}

function parseDetailDescription(value: string): string {
  const normalized = value
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();

  return normalized
    .split(/\n?\s*(?:Palier|Tier)\s*:\s*\d+/i)[0]
    .trim();
}

function parseTier(value: string): number | undefined {
  const match = value.match(/(?:Palier|Tier)\s*:\s*([1-5])/i);
  if (!match) return undefined;

  const tier = Number(match[1]);
  return tier >= 1 && tier <= 5 ? tier : undefined;
}

function redactDiagnosticBody(value: string): string {
  return value
    .replace(/(set-cookie|cookie|authorization|proxy-authorization)\s*[:=]\s*[^;\r\n<]+/gi, "$1=[redacted]")
    .replace(/(["']?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|csrf[_-]?token|session(?:id)?|password|secret)["']?\s*[:=]\s*["']?)[^"'&\s,;}]+/gi, "$1[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/gi, "$1?[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

async function readDiagnosticBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  try {
    while (bytesRead < 4096) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const chunk = value.subarray(0, 4096 - bytesRead);
      chunks.push(chunk);
      bytesRead += chunk.byteLength;
      if (chunk.byteLength < value.byteLength) break;
    }
    if (bytesRead >= 4096) void reader.cancel().catch(() => undefined);
    const bytes = new Uint8Array(bytesRead);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return redactDiagnosticBody(new TextDecoder().decode(bytes));
  } catch {
    return "[corps de réponse indisponible]";
  } finally {
    reader.releaseLock();
  }
}

function classifyHttpFailure(status: number, body: string, headers: { server?: string; cfRay?: string }): string {
  if (/cloudflare|cf-chl-|just a moment|attention required/i.test(body)) return "cloudflare-page-or-challenge";
  if (status === 403 && (headers.server?.toLowerCase().includes("cloudflare") || headers.cfRay) && /access denied|forbidden|request blocked|not authorized/i.test(body)) {
    return "cloudflare-fronted-access-denial";
  }
  if (/access denied|forbidden|request blocked|not authorized/i.test(body)) return "access-denial-page";
  if (status === 404 || /page not found|not found/i.test(body)) return "not-found";
  return "upstream-http-error";
}

async function fetchItemDetails(itemId: string, metadataUrl?: unknown) {
  const url =
    validatedGamingToolsItemUrl(metadataUrl, itemId) ??
    externalUrlForItem(itemId);
  let response: Response;

  try {
    response = await fetch(url, {
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": "PacteDuChene/1.0",
      },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const details = errorCauseDetails(error);
    const redirectRejected = /redirect/i.test(
      `${details.causeMessage ?? ""} ${error instanceof Error ? error.message : ""}`,
    );
    const causeDescription = [details.causeName, details.causeCode, details.causeMessage]
      .filter(Boolean)
      .join(" ");
    throw new PaxDeiItemDetailsSyncError(
      redirectRejected
        ? `Redirection Gaming.Tools refusée pour ${itemId}.`
        : `Échec réseau Gaming.Tools pour ${itemId}${causeDescription ? ` (${causeDescription})` : "."}`,
      redirectRejected ? "gaming-tools-redirect" : "gaming-tools-network",
      undefined,
      details.causeName,
      details.causeCode,
      details.causeMessage,
    );
  }

  if (!response.ok) {
    const requestedUrl = new URL(url);
    const diagnosticBody = await readDiagnosticBody(response);
    const responseHeaders = {
      contentType: response.headers?.get("content-type") ?? undefined,
      server: response.headers?.get("server") ?? undefined,
      retryAfter: response.headers?.get("retry-after") ?? undefined,
      cfRay: response.headers?.get("cf-ray") ?? undefined,
    };
    console.warn("[PaxDei] Réponse HTTP non réussie de Gaming.Tools", {
      itemId,
      status: response.status,
      requestedUrl: `${requestedUrl.origin}${requestedUrl.pathname}`,
      responseKind: classifyHttpFailure(response.status, diagnosticBody, responseHeaders),
      headers: responseHeaders,
      bodyExcerpt: diagnosticBody,
    });
    const retryAfterHeader = response.headers?.get("retry-after");
    const retryAfterSeconds = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
    const retryAfterDate = retryAfterHeader ? Date.parse(retryAfterHeader) : Number.NaN;
    const retryAfterMs = response.status === 429
      ? Number.isFinite(retryAfterSeconds)
        ? Math.max(0, retryAfterSeconds * 1000)
        : Number.isFinite(retryAfterDate)
          ? Math.max(0, retryAfterDate - Date.now())
          : undefined
      : undefined;
    throw new PaxDeiItemDetailsSyncError(
      `Gaming.Tools a répondu HTTP ${response.status} pour ${itemId}.`,
      "gaming-tools-http",
      response.status,
      undefined,
      undefined,
      undefined,
      retryAfterMs,
    );
  }

  let html: string;
  try {
    html = await response.text();
  } catch (error) {
    const details = errorCauseDetails(error);
    throw new PaxDeiItemDetailsSyncError(
      `Impossible de lire la réponse Gaming.Tools pour ${itemId}.`,
      "gaming-tools-response",
      undefined,
      details.causeName,
      details.causeCode,
      details.causeMessage,
    );
  }

  let title: string;
  let ogDescription: string;
  let ogImage: string;
  let ogUrl: string;
  let description: string;
  let tier: number | undefined;
  try {
    title = metaContent(html, "og:title");
    ogDescription = metaContent(html, "og:description");
    ogImage = metaContent(html, "og:image");
    ogUrl = metaContent(html, "og:url");
    if (/cloudflare|cf-chl-|<title>\s*just a moment/i.test(html)) {
      throw new Error("Réponse challenge Cloudflare reçue avec un statut HTTP réussi.");
    }
    if (!title && !ogUrl) {
      throw new Error("La réponse ne contient pas les métadonnées attendues d'une fiche objet.");
    }
    description = parseDetailDescription(ogDescription);
    tier = parseTier(ogDescription);
  } catch (error) {
    const details = errorCauseDetails(error);
    throw new PaxDeiItemDetailsSyncError(
      `Impossible d'analyser la fiche Gaming.Tools pour ${itemId}.`,
      "gaming-tools-parse",
      undefined,
      details.causeName,
      details.causeCode,
      details.causeMessage,
    );
  }

  const metadata: Record<string, unknown> = {};

  if (description) metadata.description = description;
  if (tier !== undefined) metadata.tier = tier;
  if (ogImage) metadata.detailImageUrl = ogImage;
  if (ogUrl) metadata.detailUrl = ogUrl;

  const cleanTitle = title
    .replace(/^Pax Dei Forge:\s*/i, "")
    .trim();

  return {
    name: cleanTitle,
    description,
    tier,
    imageUrl: ogImage,
    externalUrl: ogUrl || url,
    metadata,
  };
}

export class PaxDeiItemsService {
  private syncing: Promise<number> | null = null;

  async search(
    params: PaxDeiItemSearchParams & { factionId?: string } = {},
  ) {
    const allowedItemIds = params.factionId
      ? await paxDeiFactionCatalogService.getAllowedItemIds(params.factionId)
      : undefined;

    return paxDeiItemsRepository.search(
      params.q ?? "",
      params.lang ?? "fr",
      params.limit ?? 25,
      allowedItemIds ? [...allowedItemIds] : undefined,
    );
  }

  async get(itemId: string) {
    const item = await paxDeiItemsRepository.findById(itemId);
    if (!item) throw new Error("Objet Pax Dei introuvable.");
    return item;
  }

  async syncItemDetails(itemId: string) {
    return withPaxDeiItemSyncLock(() => this.syncItemDetailsUnlocked(itemId));
  }

  private async syncItemDetailsUnlocked(itemId: string) {
    let item;
    try {
      item = await paxDeiItemsRepository.findById(itemId);
    } catch (error) {
      const details = errorCauseDetails(error);
      throw new PaxDeiItemDetailsSyncError(
        `Erreur MongoDB pendant la lecture de l'objet ${itemId}.`,
        "mongodb-read",
        undefined,
        details.causeName,
        details.causeCode,
        details.causeMessage,
      );
    }
    if (!item) throw new Error("Objet Pax Dei introuvable dans le catalogue MongoDB.");

    const metadata =
      item.metadata && typeof item.metadata === "object"
        ? (item.metadata as Record<string, unknown>)
        : {};
    const detail = await fetchItemDetails(item.itemId, metadata.url);
    const mergedMetadata = {
      ...metadata,
      ...detail.metadata,
    };
    const hasDescription = Boolean(text(mergedMetadata.description));
    const hasTier = isValidTier(mergedMetadata.tier);
    if (detail.description || detail.tier !== undefined) {
      mergedMetadata.detailSyncedAt = new Date().toISOString();
    }
    let finalMetadata: Record<string, unknown>;
    let metadataWrite: Record<string, unknown>;

    try {
      const checkedAt = new Date().toISOString();
      finalMetadata = {
        ...mergedMetadata,
        detailSyncCheckedAt: checkedAt,
        detailSyncStatus: hasDescription && hasTier ? "COMPLETE" : (detail.description || detail.tier !== undefined || hasDescription || hasTier ? "PARTIAL" : "NO_DATA"),
        detailSyncMissingFields: [
          ...(!hasDescription ? ["description"] : []),
          ...(!hasTier ? ["tier"] : []),
        ],
      };
      metadataWrite = {
        ...detail.metadata,
        ...(detail.description || detail.tier !== undefined ? { detailSyncedAt: mergedMetadata.detailSyncedAt } : {}),
        detailSyncCheckedAt: finalMetadata.detailSyncCheckedAt,
        detailSyncStatus: finalMetadata.detailSyncStatus,
        detailSyncMissingFields: finalMetadata.detailSyncMissingFields,
      };
      await paxDeiItemsRepository.saveDetails(
        {
          itemId: item.itemId,
          name: detail.name || item.name,
          names: item.names,
          imageUrl: detail.imageUrl || item.imageUrl,
          externalUrl: detail.externalUrl || item.externalUrl,
          source: "gaming.tools",
          syncedAt: item.syncedAt,
          metadata: metadataWrite,
        },
      );
    } catch (error) {
      const details = errorCauseDetails(error);
      throw new PaxDeiItemDetailsSyncError(
        `Erreur MongoDB pendant l'enregistrement des détails de ${itemId}.`,
        "mongodb-write",
        undefined,
        details.causeName,
        details.causeCode,
        details.causeMessage,
      );
    }

    return {
      ...item,
      name: detail.name || item.name,
      imageUrl: detail.imageUrl || item.imageUrl,
      externalUrl: detail.externalUrl || item.externalUrl,
      metadata: finalMetadata,
    };
  }

  async syncCatalog() {
    if (this.syncing) return this.syncing;

    this.syncing = withPaxDeiItemSyncLock(async () => {
      const items = await fetchExternalItems();
      await paxDeiItemsRepository.upsertCatalogMany(items);
      return items.length;
    }).finally(() => {
      this.syncing = null;
    });

    return this.syncing;
  }

  async findExisting(itemId: string) {
    return paxDeiItemsRepository.findById(itemId);
  }
}

export const paxDeiItemsService = new PaxDeiItemsService();
