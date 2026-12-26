import type { Response } from "express";
import type { AuthenticatedRequest } from "../../middleware/auth.middleware";
import { DiscordOrderActionError, DiscordOrderLinkError, factionsService } from "./factions.service";
import type { CreateOrderInput, FactionConfigData, OrderStatus } from "./factions.types";
import { discordOrderPanelRepository } from "./factions.repository";

const param = (req: AuthenticatedRequest, name: string) => String(req.params[name] ?? "").trim();
const fail = (res: Response, error: unknown, status = 400) => res.status(status).json({ success: false, message: error instanceof Error ? error.message : "Erreur." });

export async function listFactions(_req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { factions: await factionsService.list() } }); } catch (e) { return fail(res, e, 500); } }
export async function getFaction(req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { faction: await factionsService.get(param(req, "factionId")) } }); } catch (e) { return fail(res, e, 404); } }
export async function membership(req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { factions: await factionsService.getMembership(req.user!.id) } }); } catch (e) { return fail(res, e, 400); } }
export async function listOrders(req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { orders: await factionsService.listOrders(req.user!, param(req, "factionId") as any) } }); } catch (e) { return fail(res, e, 403); } }
export async function createOrder(req: AuthenticatedRequest, res: Response) { try { return res.status(201).json({ success: true, data: { order: await factionsService.createOrder(req.user!, param(req, "factionId"), (req.body ?? {}) as CreateOrderInput) } }); } catch (e) { return fail(res, e, 400); } }
export async function listMine(req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { orders: await factionsService.listMine(req.user!) } }); } catch (e) { return fail(res, e, 400); } }
export async function getOrder(req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { order: await factionsService.getOrder(req.user!, param(req, "orderId")) } }); } catch (e) { return fail(res, e, 403); } }
export async function updateStatus(req: AuthenticatedRequest, res: Response) { try { const status = String(req.body?.status ?? "") as OrderStatus; return res.json({ success: true, data: { order: await factionsService.updateStatus(req.user!, param(req, "orderId"), status, req.body?.message ? String(req.body.message) : undefined) } }); } catch (e) { return fail(res, e, 403); } }
export async function updateFaction(req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { faction: await factionsService.updateFaction(req.user!, param(req, "factionId"), (req.body ?? {}) as Partial<FactionConfigData>) } }); } catch (e) { return fail(res, e, 403); } }
export async function botPendingOrders(_req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { orders: await factionsService.internalOrdersForBot() } }); } catch (e) { return fail(res, e, 500); } }
export async function botActiveOrders(_req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { orders: await factionsService.internalActiveOrdersForBot() } }); } catch (e) { return fail(res, e, 500); } }
export async function botAttachDiscord(req: AuthenticatedRequest, res: Response) {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : {};
  const allowedFields = new Set(["parentChannelId", "threadId", "messageId"]);
  if (Object.keys(body).some((key) => !allowedFields.has(key))) {
    return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "Champs de liaison Discord invalides." });
  }
  try {
    const order = await factionsService.attachDiscord(
      param(req, "orderId"),
      String(body.parentChannelId ?? ""),
      String(body.threadId ?? ""),
      String(body.messageId ?? ""),
    );
    return res.json({ success: true, data: { order } });
  } catch (error) {
    if (error instanceof DiscordOrderLinkError) {
      return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    }
    return fail(res, error, 500);
  }
}
export async function botArchiveOrder(req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { order: await factionsService.archiveForBot(param(req, "orderId")) } }); } catch (e) { return fail(res, e, 400); } }
export async function botFactions(_req: AuthenticatedRequest, res: Response) { try { return res.json({ success: true, data: { factions: await factionsService.list() } }); } catch (e) { return fail(res, e, 500); } }

export async function botOrderAction(req: AuthenticatedRequest, res: Response) {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : {};
  if (Object.keys(body).some((key) => !["discordId", "channelId", "action"].includes(key))) {
    return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "Champs d’action de commande invalides." });
  }
  try {
    const order = await factionsService.applyDiscordOrderAction(
      String(body.discordId ?? ""),
      String(body.channelId ?? ""),
      body.action,
    );
    return res.json({ success: true, data: { order } });
  } catch (error) {
    if (error instanceof DiscordOrderActionError) {
      return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    }
    return fail(res, error, 500);
  }
}

const discordIdPattern = /^\d{17,20}$/;
const panelLeaseTokenPattern = /^[a-f0-9-]{36}$/i;

export async function botGetOrderPanel(_req: AuthenticatedRequest, res: Response) {
  try {
    const panel = await discordOrderPanelRepository.get();
    return res.json({ success: true, data: { panel: panel ? { channelId: panel.channelId, messageId: panel.messageId } : null } });
  }
  catch (error) { return fail(res, error, 500); }
}

export async function botClaimOrderPanel(req: AuthenticatedRequest, res: Response) {
  const channelId = String(req.body?.channelId ?? "").trim();
  const leaseToken = String(req.body?.leaseToken ?? "").trim();
  if (!discordIdPattern.test(channelId) || !panelLeaseTokenPattern.test(leaseToken)) {
    return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "Identifiants de panneau invalides." });
  }
  try {
    const panel = await discordOrderPanelRepository.claim(channelId, leaseToken);
    if (!panel) return res.status(409).json({ success: false, code: "PANEL_BUSY", message: "La publication du panneau est déjà en cours." });
    return res.json({ success: true, data: { claimed: true } });
  } catch (error) { return fail(res, error, 500); }
}

export async function botCompleteOrderPanel(req: AuthenticatedRequest, res: Response) {
  const channelId = String(req.body?.channelId ?? "").trim();
  const messageId = String(req.body?.messageId ?? "").trim();
  const leaseToken = String(req.body?.leaseToken ?? "").trim();
  if (![channelId, messageId].every((id) => discordIdPattern.test(id)) || !panelLeaseTokenPattern.test(leaseToken)) {
    return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "Identifiants de panneau invalides." });
  }
  try {
    const panel = await discordOrderPanelRepository.complete(channelId, messageId, leaseToken);
    if (!panel) return res.status(409).json({ success: false, code: "PANEL_LEASE_EXPIRED", message: "Le verrou de publication a expiré." });
    return res.json({ success: true, data: { panel } });
  } catch (error) { return fail(res, error, 500); }
}

export async function botReleaseOrderPanel(req: AuthenticatedRequest, res: Response) {
  const leaseToken = String(req.body?.leaseToken ?? "").trim();
  if (!panelLeaseTokenPattern.test(leaseToken)) {
    return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "Jeton de verrou invalide." });
  }
  try {
    await discordOrderPanelRepository.release(leaseToken);
    return res.json({ success: true });
  } catch (error) { return fail(res, error, 500); }
}
