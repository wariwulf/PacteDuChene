import type { Response } from "express";
import type { AuthenticatedRequest } from "../../middleware/auth.middleware";
import {
  PaxDeiItemDetailsSyncError,
  paxDeiItemsService,
} from "./paxdei.items.service";
import { paxDeiItemsRepository } from "./paxdei.items.repository";
import { paxDeiFactionCatalogService } from "./paxdei.faction-catalog.service";
import { paxDeiItemsDetailsSyncService } from "./paxdei.items-details-sync.service";

function param(req: AuthenticatedRequest, name: string): string {
  const value = req.params[name];
  return typeof value === "string" ? value : "";
}

export async function search(req: AuthenticatedRequest, res: Response) {
  try {
    const factionId =
      typeof req.query.factionId === "string"
        ? req.query.factionId.trim()
        : "";

    const allowedItemIds = factionId
      ? await paxDeiFactionCatalogService.getAllowedItemIds(factionId)
      : undefined;

    const items = await paxDeiItemsRepository.search(
      typeof req.query.q === "string" ? req.query.q : "",
      typeof req.query.lang === "string" ? req.query.lang : "fr",
      typeof req.query.limit === "string" ? Number(req.query.limit) : 25,
      allowedItemIds ? [...allowedItemIds] : undefined,
    );

    return res.json({ success: true, data: { items } });
  } catch (error) {
    return res.status(502).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Impossible de rechercher les objets Pax Dei.",
    });
  }
}

export async function get(req: AuthenticatedRequest, res: Response) {
  try {
    return res.json({
      success: true,
      data: { item: await paxDeiItemsService.get(param(req, "itemId")) },
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Objet Pax Dei introuvable.",
    });
  }
}

export async function sync(req: AuthenticatedRequest, res: Response) {
  try {
    const count = await paxDeiItemsService.syncCatalog();
    return res.json({ success: true, data: { count } });
  } catch (error) {
    return res.status(502).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Synchronisation impossible.",
    });
  }
}

export async function syncDetails(req: AuthenticatedRequest, res: Response) {
  const itemId = param(req, "itemId");

  try {
    const item = await paxDeiItemsService.syncItemDetails(itemId);
    return res.json({ success: true, data: { item } });
  } catch (error) {
    const syncError =
      error instanceof PaxDeiItemDetailsSyncError ? error : undefined;
    const message =
      error instanceof Error ? error.message : "Erreur inconnue.";
    const safeMessage = message
      .replace(/mongodb(?:\+srv)?:\/\/\S+/gi, "mongodb://[redacted]")
      .slice(0, 500);

    console.error("[PaxDei] Échec de synchronisation des détails", {
      itemId,
      stage: syncError?.stage ?? "mongodb-read",
      upstreamStatus: syncError?.upstreamStatus,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorCode: syncError?.causeCode,
      causeName: syncError?.causeName,
      causeMessage: syncError?.causeMessage
        ?.replace(/mongodb(?:\+srv)?:\/\/\S+/gi, "mongodb://[redacted]")
        .slice(0, 300),
      message: safeMessage,
    });

    const status =
      error instanceof Error &&
      error.message.includes("introuvable dans le catalogue MongoDB")
        ? 404
        : 502;
    return res.status(status).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Actualisation des détails Pax Dei impossible.",
    });
  }
}

export async function detailsSyncStatus(_req: AuthenticatedRequest, res: Response) {
  try {
    return res.json({ success: true, data: await paxDeiItemsDetailsSyncService.getStatus() });
  } catch (error) {
    return res.status(500).json({ success: false, message: error instanceof Error ? error.message : "État indisponible." });
  }
}

export async function startDetailsSync(req: AuthenticatedRequest, res: Response) {
  try {
    const delayMs = req.body?.delayMs === undefined ? undefined : Number(req.body.delayMs);
    if (delayMs !== undefined && !Number.isFinite(delayMs)) {
      return res.status(400).json({ success: false, message: "delayMs doit être un nombre valide." });
    }
    const job = await paxDeiItemsDetailsSyncService.start(delayMs);
    return res.status(202).json({ success: true, data: { job } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Démarrage impossible.";
    const status = /Reprise possible après/i.test(message) ? 429 : /déjà en cours|tâche est en pause/i.test(message) ? 409 : 500;
    return res.status(status).json({ success: false, message });
  }
}

export async function stopDetailsSync(_req: AuthenticatedRequest, res: Response) {
  try {
    return res.json({ success: true, data: await paxDeiItemsDetailsSyncService.stop() });
  } catch (error) {
    return res.status(500).json({ success: false, message: error instanceof Error ? error.message : "Arrêt impossible." });
  }
}

export async function resumeDetailsSync(_req: AuthenticatedRequest, res: Response) {
  try {
    const job = await paxDeiItemsDetailsSyncService.resume();
    return res.status(202).json({ success: true, data: { job } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Reprise impossible.";
    return res.status(/déjà en cours/i.test(message) ? 409 : 400).json({ success: false, message });
  }
}

export async function retryFailedDetailsSync(_req: AuthenticatedRequest, res: Response) {
  try {
    const job = await paxDeiItemsDetailsSyncService.retryFailed();
    return res.status(202).json({ success: true, data: { job } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Relance impossible.";
    return res.status(/déjà en cours/i.test(message) ? 409 : 400).json({ success: false, message });
  }
}

export async function recheckIncompleteDetailsSync(_req: AuthenticatedRequest, res: Response) {
  try {
    const job = await paxDeiItemsDetailsSyncService.recheckIncomplete();
    return res.status(202).json({ success: true, data: { job } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Revérification impossible.";
    const status = /déjà en cours/i.test(message) ? 409 : /Reprise possible après/i.test(message) ? 429 : 400;
    return res.status(status).json({ success: false, message });
  }
}
