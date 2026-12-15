import type { Request, Response } from "express";
import { botService } from "./bot.service";
import { economyService } from "../economy/economy.service";
import { paxDeiItemsService } from "../paxdei/paxdei.items.service";
import { BotOrderCreationError, factionsService } from "../factions/factions.service";
import type { BotMemberSyncInput } from "./bot.types";

export async function getBotHealth(_req: Request, res: Response) {
  return res.status(200).json({ success: true, service: "pacte-discord-bot-api" });
}

const BOT_SEARCH_FACTIONS = new Set([
  "domaine-du-chene",
  "guilde-des-artisans",
  "confrerie-de-lepee",
]);

/** Recherche en lecture seule, limitée au catalogue de la faction demandée. */
export async function searchPaxDeiItemsForBot(req: Request, res: Response) {
  const factionId = typeof req.query.factionId === "string" ? req.query.factionId.trim() : "";
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const rawLimit = req.query.limit;
  const limit = rawLimit === undefined ? 25 : typeof rawLimit === "string" ? Number(rawLimit) : Number.NaN;

  if (!BOT_SEARCH_FACTIONS.has(factionId)) {
    return res.status(400).json({ success: false, message: "Faction Pax Dei invalide." });
  }
  if (!query || query.length > 100) {
    return res.status(400).json({ success: false, message: "Le texte recherché doit contenir entre 1 et 100 caractères." });
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
    return res.status(400).json({ success: false, message: "limit doit être un entier compris entre 1 et 25." });
  }

  try {
    const items = await paxDeiItemsService.search({ factionId, q: query, lang: "fr", limit });
    return res.status(200).json({
      success: true,
      data: {
        items: items.map((item) => ({
          itemId: item.itemId,
          name: item.name,
          ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
          ...(item.externalUrl ? { externalUrl: item.externalUrl } : {}),
        })),
      },
    });
  } catch (error) {
    return res.status(502).json({
      success: false,
      message: error instanceof Error ? error.message : "Recherche du catalogue Pax Dei impossible.",
    });
  }
}

export async function createFactionOrderForBot(req: Request, res: Response) {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : {};
  if (Object.prototype.hasOwnProperty.call(body, "requesterId")) {
    return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "requesterId n’est pas accepté." });
  }

  try {
    const result = await factionsService.createOrderFromDiscord(
      String(body.discordId ?? ""),
      String(req.params.factionId ?? "").trim(),
      String(body.itemId ?? ""),
      body.quantity,
    );
    const item = result.order.items[0];
    return res.status(201).json({
      success: true,
      data: {
        order: {
          id: String(result.order._id),
          orderId: result.order.orderId,
          sequenceNumber: result.order.sequenceNumber,
          faction: {
            factionId: result.faction.factionId,
            name: result.faction.name,
          },
          item: item ? {
            itemId: item.itemId,
            name: item.name,
            quantity: item.quantity,
          } : null,
          items: result.order.items,
          recipeIngredients: result.order.recipeIngredients ?? [],
          kind: result.order.kind,
          visibility: result.order.visibility,
          status: result.order.status,
        },
      },
    });
  } catch (error) {
    if (error instanceof BotOrderCreationError) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code,
        message: error.message,
      });
    }
    console.error("Erreur interne de création de commande Discord :", error);
    return res.status(500).json({
      success: false,
      code: "ORDER_CREATION_FAILED",
      message: "Impossible de créer la commande pour le moment.",
    });
  }
}

export async function getMemberByDiscordId(req: Request, res: Response) {
  try {
    const member = await botService.findMemberByDiscordId(String(req.params.discordId ?? ""));
    if (!member) {
      return res.status(404).json({
        success: false,
        message: "Aucun compte Pacte actif ou suspendu n'est lié à ce compte Discord.",
      });
    }
    return res.status(200).json({ success: true, data: member });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : "Impossible de résoudre le membre Discord.",
    });
  }
}

export async function syncDiscordMember(req: Request, res: Response) {
  try {
    const body = (req.body ?? {}) as Partial<BotMemberSyncInput>;
    const result = await botService.syncMember({
      discordId: String(body.discordId ?? ""),
      username: body.username === undefined ? undefined : String(body.username),
      displayName: body.displayName === undefined ? undefined : String(body.displayName),
      avatarUrl: body.avatarUrl === undefined ? undefined : String(body.avatarUrl),
      clanRole: body.clanRole === undefined ? null : body.clanRole,
    });

    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : "Impossible de synchroniser le membre Discord.",
    });
  }
}


/**
 * Retourne les soldes économiques d'un membre à partir de son identifiant Discord.
 *
 * Le bot utilise l'identifiant Discord, tandis que le module économie travaille
 * avec le memberId Pacte. On résout donc d'abord le membre lié.
 */
export async function getBotBalances(req: Request, res: Response) {
  try {
    const discordId = String(req.params.discordId ?? "").trim();

    if (!discordId) {
      return res.status(400).json({
        success: false,
        message: "discordId est requis.",
      });
    }

    const member = await botService.findMemberByDiscordId(discordId);

    if (!member) {
      return res.status(404).json({
        success: false,
        message: "Aucun compte Pacte actif ou suspendu n'est lié à ce compte Discord.",
      });
    }

    const balances = await economyService.getBalances(member.memberId);

    // Même contrat que l'API économie classique :
    // data contient un objet avec la propriété balances.
    return res.status(200).json({
      success: true,
      data: { balances },
    });
  } catch (error) {
    console.error("Erreur récupération soldes Discord :", error);

    return res.status(500).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Impossible de récupérer les soldes économiques.",
    });
  }
}

export async function completeDiscordMembersSync(req: Request, res: Response) {
  try {
    const seenDiscordIds = Array.isArray(req.body?.seenDiscordIds)
      ? req.body.seenDiscordIds.map((id: unknown) => String(id))
      : null;

    if (!seenDiscordIds) {
      return res.status(400).json({ success: false, message: "seenDiscordIds doit être un tableau." });
    }

    const result = await botService.completeFullSync(seenDiscordIds);
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : "Impossible de finaliser la synchronisation.",
    });
  }
}


export async function claimDailyReward(req: Request, res: Response) {
  try {
    const discordId = String(req.body?.discordId ?? "").trim();

    if (!discordId) {
      return res.status(400).json({
        success: false,
        message: "discordId est requis.",
      });
    }

    const member = await botService.findMemberByDiscordId(discordId);

    if (!member) {
      return res.status(404).json({
        success: false,
        message: "Aucun compte Pacte actif ou suspendu n'est lié à ce compte Discord.",
      });
    }

    const result = await economyService.claimDailyReward(member.memberId);

    return res.status(200).json({
      success: true,
      data: {
        granted: result.granted,
        amount: result.amount,
        currencyId: result.currencyId,
        currencyImage: result.currencyImage,
        newBalance: result.newBalance,
        message: result.message,
      },
    });
  } catch (error) {
    console.error("Erreur récompense quotidienne Discord :", error);

    return res.status(500).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Impossible d'attribuer la récompense quotidienne.",
    });
  }
}


export async function rewardVoiceTick(req: Request, res: Response) {
  try {
    const guildId = String(req.body?.guildId ?? "").trim();

    const members = Array.isArray(req.body?.members)
      ? req.body.members
          .map((member: unknown) => {
            if (!member || typeof member !== "object") {
              return null;
            }

            const value = member as Record<string, unknown>;

            return {
              discordId: String(value.discordId ?? "").trim(),
              channelId:
                value.channelId === undefined ||
                value.channelId === null
                  ? null
                  : String(value.channelId),
            };
          })
          .filter(
            (
              member: {
                discordId: string;
                channelId: string | null;
              } | null
            ): member is {
              discordId: string;
              channelId: string | null;
            } => Boolean(member?.discordId)
          )
      : null;

    if (!guildId) {
      return res.status(400).json({
        success: false,
        message: "guildId est requis.",
      });
    }

    if (!members) {
      return res.status(400).json({
        success: false,
        message: "members doit être un tableau.",
      });
    }

    const result = await economyService.rewardVoiceTick(
      guildId,
      members
    );

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error(
      "Erreur récompenses vocales Discord :",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        error instanceof Error
          ? error.message
          : "Impossible de traiter les récompenses vocales.",
    });
  }
}
