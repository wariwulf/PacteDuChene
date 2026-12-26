import { UserRole } from "../../common/constants/roles";
import type { AuthenticatedUser } from "../auth/auth.types";
import { User } from "../users/user.model";
import { findByDiscordId } from "../discord/discord.repository";
import { botService } from "../bot/bot.service";
import { paxDeiItemsService } from "../paxdei/paxdei.items.service";
import { getRecipeForItem, RecipeLookupError } from "../paxdei/paxdei.recipes.service";
import { paxDeiFactionCatalogService } from "../paxdei/paxdei.faction-catalog.service";
import { factionsRepository, ordersRepository } from "./factions.repository";
import type { CreateOrderInput, FactionConfigData, FactionId, OrderStatus, OrderItemSnapshot, RecipeIngredientSnapshot } from "./factions.types";

const DEFAULT_FACTIONS: FactionConfigData[] = [
  { factionId: "domaine-du-chene", name: "Domaine du Chêne", shortName: "Domaine", description: "Récolte, ressources et approvisionnement du Pacte.", icon: "🌳", leaderRoleId: "1523341164558946335", memberRoleIds: ["1485572407241736314", "1484103440551379035", "1484103523476967505"], orderChannelId: "1549033248535879720", enabled: true },
  { factionId: "guilde-des-artisans", name: "Guilde des Artisans", shortName: "Artisans", description: "Fabrication, équipement et métiers d'artisanat.", icon: "⚒️", leaderRoleId: "1543357652933804062", memberRoleIds: ["1484103689432989807", "1485568618581201007", "1482371845599662150"], orderChannelId: "1549033519433515099", enabled: true },
  { factionId: "confrerie-de-lepee", name: "Confrérie de l'Épée", shortName: "Confrérie", description: "Combat, chasse et récupération sur les ennemis.", icon: "⚔️", leaderRoleId: "1543358103347531886", memberRoleIds: ["1484103360813727857", "1485569219469906021", "1484103284871528588"], orderChannelId: "1549033666041217114", enabled: true },
];

async function discordRoleIds(discordId?: string): Promise<string[]> {
  const guildId = process.env.DISCORD_GUILD_ID?.trim();
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!guildId || !token || !discordId) return [];
  try {
    const response = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${discordId}`, { headers: { Authorization: `Bot ${token}` }, cache: "no-store" });
    if (!response.ok) return [];
    const body = await response.json() as { roles?: unknown };
    return Array.isArray(body.roles) ? body.roles.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}

function isGlobalAdmin(user: Pick<AuthenticatedUser, "role">) { return user.role === UserRole.OWNER || user.role === UserRole.ADMIN; }

type OrderCreator = Pick<AuthenticatedUser, "id" | "role">;

const BOT_ORDER_FACTIONS: readonly FactionId[] = [
  "domaine-du-chene",
  "guilde-des-artisans",
  "confrerie-de-lepee",
];

export class DiscordOrderLinkError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string, message: string) {
    super(message);
    this.name = "DiscordOrderLinkError";
  }
}

export type BotOrderCreationErrorCode =
  | "INVALID_DISCORD_ID"
  | "ACCOUNT_NOT_LINKED"
  | "ACCOUNT_SUSPENDED"
  | "ACCOUNT_UNAVAILABLE"
  | "FACTION_NOT_FOUND"
  | "FACTION_DISABLED"
  | "INVALID_ITEM"
  | "ITEM_NOT_FOUND"
  | "ITEM_NOT_ALLOWED"
  | "INVALID_QUANTITY"
  | "ORDER_NOT_CREATABLE";

export class BotOrderCreationError extends Error {
  constructor(
    public readonly code: BotOrderCreationErrorCode,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "BotOrderCreationError";
  }
}

export type DiscordOrderAction = "CLAIM" | "ACCEPT" | "START" | "READY" | "COMPLETE";

export class DiscordOrderActionError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string, message: string) {
    super(message);
    this.name = "DiscordOrderActionError";
  }
}

export function aggregateRecipeIngredients(
  entries: Array<{ item: OrderItemSnapshot; ingredients: RecipeIngredientSnapshot[] }>,
) {
  const ingredients = new Map<string, RecipeIngredientSnapshot>();
  for (const { item, ingredients: recipeIngredients } of entries) {
    for (const ingredient of recipeIngredients) {
      const quantity = ingredient.quantity * item.quantity;
      if (!Number.isSafeInteger(quantity) || quantity < 1 || !ingredient.name.trim()) {
        throw new Error(`La recette de « ${item.name} » contient un ingrédient invalide.`);
      }
      const key = ingredient.itemId
        ? `item:${ingredient.itemId}`
        : `name:${ingredient.name.trim().toLocaleLowerCase()}`;
      const existing = ingredients.get(key);
      if (existing) existing.quantity += quantity;
      else ingredients.set(key, { ...ingredient, quantity });
    }
  }
  return [...ingredients.values()];
}

async function calculateRecipeIngredients(items: OrderItemSnapshot[]) {
  const entries: Array<{ item: OrderItemSnapshot; ingredients: RecipeIngredientSnapshot[] }> = [];
  for (const item of items) {
    if (item.kind !== "PAXDEI_ITEM") {
      throw new Error(`L’élément « ${item.name} » ne possède pas de recette Pax Dei vérifiable.`);
    }
    const recipe = await getRecipeForItem(item.itemId);
    entries.push({ item, ingredients: recipe.ingredients });
  }
  return aggregateRecipeIngredients(entries);
}

export class FactionsService {
  async ensureDefaults() {
    for (const faction of DEFAULT_FACTIONS) await factionsRepository.upsert(faction);
  }

  async list() { await this.ensureDefaults(); return factionsRepository.findAll(); }
  async get(factionId: string) { await this.ensureDefaults(); const faction = await factionsRepository.findById(factionId); if (!faction) throw new Error("Faction introuvable."); return faction; }

  async getMembership(userId: string) {
    await this.ensureDefaults();
    const user = await User.findById(userId).select("discord role profile").lean();
    if (!user) throw new Error("Membre introuvable.");
    const roles = await discordRoleIds(user.discord?.discordId);
    const factions = await factionsRepository.findAll();
    return factions.map((faction) => ({
      factionId: faction.factionId,
      member: isGlobalAdmin(user as any) || faction.memberRoleIds.some((id) => roles.includes(id)) || roles.includes(faction.leaderRoleId),
      leader: isGlobalAdmin(user as any) || roles.includes(faction.leaderRoleId),
    }));
  }

  async canView(user: AuthenticatedUser, factionId: string) {
    if (isGlobalAdmin(user)) return true;
    const faction = await this.get(factionId);
    if (user.factionRoleId === faction.leaderRoleId) return true;
    const userDoc = await User.findById(user.id).select("discord").lean();
    const roles = await discordRoleIds(userDoc?.discord?.discordId);
    return faction.memberRoleIds.some((id) => roles.includes(id)) || roles.includes(faction.leaderRoleId);
  }

  async canManage(user: AuthenticatedUser, factionId: string) {
    if (isGlobalAdmin(user)) return true;
    const faction = await this.get(factionId);
    if (user.factionRoleId === faction.leaderRoleId) return true;
    const userDoc = await User.findById(user.id).select("discord").lean();
    const roles = await discordRoleIds(userDoc?.discord?.discordId);
    return roles.includes(faction.leaderRoleId);
  }

  async createOrderFromDiscord(
    discordIdInput: string,
    factionIdInput: string,
    itemIdInput: string,
    quantityInput: unknown,
  ) {
    const discordId = String(discordIdInput ?? "").trim();
    if (!/^\d{17,20}$/.test(discordId)) {
      throw new BotOrderCreationError("INVALID_DISCORD_ID", 400, "Identifiant Discord invalide.");
    }
    if (!BOT_ORDER_FACTIONS.includes(factionIdInput as FactionId)) {
      throw new BotOrderCreationError("FACTION_NOT_FOUND", 404, "Faction introuvable.");
    }
    const factionId = factionIdInput as FactionId;
    const itemId = String(itemIdInput ?? "").trim();
    if (!itemId || itemId.length > 200) {
      throw new BotOrderCreationError("INVALID_ITEM", 400, "Identifiant d’objet invalide.");
    }
    if (!Number.isSafeInteger(quantityInput) || Number(quantityInput) < 1 || Number(quantityInput) > 99999) {
      throw new BotOrderCreationError("INVALID_QUANTITY", 400, "La quantité doit être un entier compris entre 1 et 99 999.");
    }
    const quantity = Number(quantityInput);

    const member = await botService.findMemberByDiscordId(discordId);
    if (!member) {
      const link = await findByDiscordId(discordId);
      if (link) {
        throw new BotOrderCreationError("ACCOUNT_UNAVAILABLE", 403, "Le compte Pacte lié n’est pas disponible.");
      }
      throw new BotOrderCreationError("ACCOUNT_NOT_LINKED", 403, "Aucun compte Pacte n’est lié à ce compte Discord.");
    }
    if (member.status === "SUSPENDED") {
      throw new BotOrderCreationError("ACCOUNT_SUSPENDED", 403, "Le compte Pacte est suspendu.");
    }
    if (member.status !== "ACTIVE") {
      throw new BotOrderCreationError("ACCOUNT_UNAVAILABLE", 403, "Le compte Pacte n’est pas actif.");
    }

    const faction = await this.get(factionId);
    if (!faction.enabled) {
      throw new BotOrderCreationError("FACTION_DISABLED", 409, "Cette faction est désactivée.");
    }

    let catalogItem;
    try {
      catalogItem = await paxDeiItemsService.get(itemId);
    } catch (error) {
      if (error instanceof Error && error.message === "Objet Pax Dei introuvable.") {
        throw new BotOrderCreationError("ITEM_NOT_FOUND", 404, "Objet introuvable dans le catalogue Pax Dei.");
      }
      throw error;
    }
    if (!(await paxDeiFactionCatalogService.isAllowed(factionId, catalogItem.itemId))) {
      throw new BotOrderCreationError("ITEM_NOT_ALLOWED", 422, "Cet objet n’est pas disponible pour cette faction.");
    }

    try {
      const order = await this.createOrder(
        { id: member.memberId, role: member.role },
        factionId,
        {
          items: [{
            itemId: catalogItem.itemId,
            name: catalogItem.name,
            quantity,
            kind: "PAXDEI_ITEM",
          }],
        },
      );
      return { order, faction };
    } catch (error) {
      if (error instanceof RecipeLookupError) {
        throw new BotOrderCreationError("ORDER_NOT_CREATABLE", 422, "La recette requise est indisponible pour cet objet.");
      }
      throw error;
    }
  }

  async createOrder(user: OrderCreator, factionId: string, input: CreateOrderInput) {
    const faction = await this.get(factionId);
    if (!faction.enabled) throw new Error("Cette faction est désactivée.");
    if (!Array.isArray(input.items) || input.items.length === 0) throw new Error("Ajoutez au moins un élément à la commande.");
    if (input.items.length > 20) throw new Error("Une commande ne peut pas contenir plus de 20 lignes d’objets.");

    const itemsById = new Map<string, OrderItemSnapshot>();
    for (const raw of input.items) {
      const quantity = Number(raw.quantity);
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99999) {
        throw new Error("Chaque quantité commandée doit être un entier compris entre 1 et 99 999.");
      }

      const itemId = String(raw.itemId ?? "").trim();
      const name = String(raw.name ?? "").trim();
      if (!itemId || !name) throw new Error("Chaque élément doit avoir un identifiant et un nom.");

      const kind = raw.kind === "CUSTOM" ? "CUSTOM" : "PAXDEI_ITEM";
      let item: OrderItemSnapshot = {
        itemId,
        name,
        imageUrl: raw.imageUrl,
        externalUrl: raw.externalUrl,
        quantity,
        kind,
      };
      if (kind === "PAXDEI_ITEM") {
        const catalog = await paxDeiItemsService.get(itemId);
        item = {
          ...item,
          itemId: catalog.itemId,
          name: catalog.name,
          imageUrl: catalog.imageUrl,
          externalUrl: catalog.externalUrl,
        };
      }
      const key = `${item.kind}:${item.itemId}`;
      const existing = itemsById.get(key);
      if (existing) {
        if (existing.quantity + item.quantity > 99999) {
          throw new Error("La quantité cumulée d’un objet ne peut pas dépasser 99 999.");
        }
        existing.quantity += item.quantity;
      } else {
        itemsById.set(key, item);
      }
    }
    const items = [...itemsById.values()];
    if (!items.length) throw new Error("Aucun élément valide dans la commande.");

    const source = input.kind === "CLAN" ? "CLAN" : "MEMBER";
    if (source === "CLAN" && !isGlobalAdmin(user)) throw new Error("Seul le propriétaire peut créer une commande de clan.");

    const kind = input.kind ?? (factionId === "domaine-du-chene" ? "RESOURCE" : factionId === "guilde-des-artisans" ? "CRAFT" : "LOOT");
    const calculatedIngredients = kind === "CRAFT"
      ? await calculateRecipeIngredients(items)
      : [];
    const orderId = `CMD-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const sequenceNumber = await ordersRepository.reserveSequenceNumber(faction.factionId as FactionId);
    return ordersRepository.create({
      orderId, factionId: faction.factionId as FactionId, sequenceNumber, requesterId: user.id, source,
      kind,
      visibility: input.visibility ?? "PUBLIC", status: "PENDING", title: (input.title?.trim() || items.map((i) => `${i.quantity} × ${i.name}`).join(", ")).slice(0, 160),
      message: input.message?.trim(),
      items,
      recipeIngredients: calculatedIngredients,
    });
  }

  async listOrders(user: AuthenticatedUser, factionId: FactionId) {
    if (!(await this.canView(user, factionId))) throw new Error("Accès interdit.");
    const orders = await ordersRepository.findForFaction(factionId);
    if (isGlobalAdmin(user) || await this.canManage(user, factionId)) return orders;
    return orders.filter((order) => order.visibility === "PUBLIC" || order.requesterId === user.id);
  }

  async listMine(user: AuthenticatedUser) { return ordersRepository.findForRequester(user.id); }

  async getOrder(user: AuthenticatedUser, orderId: string) {
    const order = await ordersRepository.findById(orderId);
    if (!order) throw new Error("Commande introuvable.");
    const allowed = order.requesterId === user.id || await this.canView(user, order.factionId) && (order.visibility === "PUBLIC" || await this.canManage(user, order.factionId));
    if (!allowed) throw new Error("Vous ne pouvez pas consulter cette commande.");
    return order;
  }

  async updateStatus(user: AuthenticatedUser, orderId: string, status: OrderStatus, message?: string) {
    const order = await ordersRepository.findById(orderId);
    if (!order) throw new Error("Commande introuvable.");
    if (order.archivedAt) throw new Error("Cette commande est archivée et ne peut plus être modifiée.");
    const mayComplete = status === "COMPLETED" && (order.requesterId === user.id || isGlobalAdmin(user));
    if (!mayComplete && !(await this.canManage(user, order.factionId)) && !(isGlobalAdmin(user))) throw new Error("Seul le chef de faction peut gérer cette commande.");
    if (status === "COMPLETED" && !mayComplete) {
      throw new Error("Seul le demandeur initial ou un administrateur peut terminer cette commande.");
    }
    const allowedTransitions: Record<OrderStatus, OrderStatus[]> = {
      PENDING: ["ACCEPTED", "REFUSED", "CANCELLED"], ACCEPTED: ["IN_PROGRESS", "REFUSED", "CANCELLED"], IN_PROGRESS: ["READY", "CANCELLED"], READY: ["COMPLETED", "IN_PROGRESS"], COMPLETED: [], REFUSED: [], CANCELLED: [],
    };
    if (status === order.status) return order;
    if (!allowedTransitions[order.status].includes(status)) throw new Error(`Transition ${order.status} → ${status} impossible.`);
    const updated = await ordersRepository.updateStatus(orderId, order.status, status, message);
    if (!updated) throw new Error("La commande a changé entre-temps. Actualise-la puis réessaie.");
    return updated;
  }

  async applyDiscordOrderAction(discordIdInput: string, channelIdInput: string, actionInput: unknown) {
    const discordId = String(discordIdInput ?? "").trim();
    const channelId = String(channelIdInput ?? "").trim();
    if (!/^\d{17,20}$/.test(discordId) || !/^\d{17,20}$/.test(channelId)) {
      throw new DiscordOrderActionError(400, "INVALID_DISCORD_ID", "Identifiant Discord invalide.");
    }
    const action = String(actionInput ?? "").trim().toUpperCase() as DiscordOrderAction;
    if (!["CLAIM", "ACCEPT", "START", "READY", "COMPLETE"].includes(action)) {
      throw new DiscordOrderActionError(400, "INVALID_ACTION", "Action de commande invalide.");
    }

    const member = await botService.findMemberByDiscordId(discordId);
    if (!member || member.status !== "ACTIVE") {
      throw new DiscordOrderActionError(403, "ACCOUNT_INACTIVE", "Un compte Pacte actif lié à Discord est requis.");
    }
    const order = await ordersRepository.findByDiscordChannelId(channelId);
    if (!order) throw new DiscordOrderActionError(404, "ORDER_NOT_FOUND", "Aucune commande n’est associée à ce salon.");
    if (order.archivedAt) {
      throw new DiscordOrderActionError(410, "ORDER_ARCHIVED", "Cette commande est archivée; ses actions ne sont plus disponibles.");
    }
    const faction = await this.get(order.factionId);
    const isAdmin = member.role === UserRole.OWNER || member.role === UserRole.ADMIN;
    const roleIds = isAdmin ? [] : await discordRoleIds(discordId);
    const isLeader = roleIds.includes(faction.leaderRoleId);
    const isFactionMember = isLeader || faction.memberRoleIds.some((roleId) => roleIds.includes(roleId));

    if (action === "CLAIM") {
      if (!isAdmin && !isFactionMember) {
        throw new DiscordOrderActionError(403, "FACTION_MEMBERSHIP_REQUIRED", "Seuls les membres actifs de cette faction peuvent prendre la commande.");
      }
      if (order.status !== "PENDING") {
        throw new DiscordOrderActionError(409, "ORDER_NOT_CLAIMABLE", "Cette commande n’est plus en attente.");
      }
      if (order.assignedToId && order.assignedToId !== member.memberId) {
        throw new DiscordOrderActionError(409, "ORDER_ALREADY_CLAIMED", "Cette commande est déjà prise en charge par un autre artisan.");
      }
      const claimed = await ordersRepository.claim(order.orderId, member.memberId, member.displayName);
      if (claimed) return claimed;
      const current = await ordersRepository.findById(order.orderId);
      if (current?.assignedToId === member.memberId) return current;
      if (current?.assignedToId) {
        throw new DiscordOrderActionError(409, "ORDER_ALREADY_CLAIMED", "Cette commande vient d’être prise en charge par un autre artisan.");
      }
      throw new DiscordOrderActionError(409, "ORDER_CHANGED", "La commande a changé; actualise le salon puis réessaie.");
    }

    const transitions: Record<Exclude<DiscordOrderAction, "CLAIM">, { from: OrderStatus; to: OrderStatus }> = {
      ACCEPT: { from: "PENDING", to: "ACCEPTED" },
      START: { from: "ACCEPTED", to: "IN_PROGRESS" },
      READY: { from: "IN_PROGRESS", to: "READY" },
      COMPLETE: { from: "READY", to: "COMPLETED" },
    };
    const transition = transitions[action as Exclude<DiscordOrderAction, "CLAIM">];
    if (order.status !== transition.from) {
      throw new DiscordOrderActionError(409, "INVALID_TRANSITION", `La commande doit être au statut ${transition.from} pour cette action.`);
    }

    if (action === "COMPLETE") {
      if (order.requesterId !== member.memberId && !isAdmin) {
        throw new DiscordOrderActionError(403, "COMPLETION_FORBIDDEN", "Seul le demandeur initial ou un administrateur peut terminer cette commande.");
      }
    } else {
      if (!isAdmin && !isFactionMember) {
        throw new DiscordOrderActionError(403, "FACTION_MEMBERSHIP_REQUIRED", "Un membre actif de la faction est requis pour faire progresser cette commande.");
      }
      const isAssigned = order.assignedToId === member.memberId;
      if (!isAdmin && !isLeader && !isAssigned) {
        throw new DiscordOrderActionError(403, "ORDER_NOT_ASSIGNED_TO_MEMBER", "Prends d’abord cette commande en charge pour la faire progresser.");
      }
    }

    const updated = await ordersRepository.transitionStatus(
      order.orderId,
      transition.from,
      transition.to,
      action !== "COMPLETE" && !isAdmin && !isLeader ? member.memberId : undefined,
    );
    if (!updated) {
      throw new DiscordOrderActionError(409, "ORDER_CHANGED", "La commande a changé; actualise le salon puis réessaie.");
    }
    return updated;
  }

  async attachDiscord(orderIdInput: string, parentChannelIdInput: string, threadIdInput: string, messageIdInput: string) {
    const orderId = String(orderIdInput ?? "").trim();
    const parentChannelId = String(parentChannelIdInput ?? "").trim();
    const threadId = String(threadIdInput ?? "").trim();
    const messageId = String(messageIdInput ?? "").trim();
    const snowflakePattern = /^\d{17,20}$/;
    if (!orderId) throw new DiscordOrderLinkError(400, "INVALID_ORDER_ID", "Référence de commande invalide.");
    if (![parentChannelId, threadId, messageId].every((id) => snowflakePattern.test(id))) {
      throw new DiscordOrderLinkError(400, "INVALID_DISCORD_ID", "Les identifiants Discord fournis sont invalides.");
    }

    const order = await ordersRepository.findById(orderId);
    if (!order) throw new DiscordOrderLinkError(404, "ORDER_NOT_FOUND", "Commande introuvable.");
    const faction = await factionsRepository.findById(order.factionId);
    if (!faction || faction.orderChannelId !== parentChannelId) {
      throw new DiscordOrderLinkError(400, "INVALID_PARENT_CHANNEL", "Le salon parent ne correspond pas à la faction de cette commande.");
    }
    if (order.discordThreadId && order.discordThreadId !== threadId) {
      throw new DiscordOrderLinkError(409, "THREAD_ALREADY_LINKED", "Un autre fil Discord est déjà associé à cette commande.");
    }

    const attached = await ordersRepository.attachDiscord(orderId, parentChannelId, threadId, messageId);
    if (attached) return attached;

    // Le filtre de repository empêche une requête concurrente d'écraser une
    // liaison différente. Relire pour rendre l'opération idempotente et explicite.
    const current = await ordersRepository.findById(orderId);
    if (!current) throw new DiscordOrderLinkError(404, "ORDER_NOT_FOUND", "Commande introuvable.");
    if (current.discordThreadId === threadId) return current;
    throw new DiscordOrderLinkError(409, "THREAD_ALREADY_LINKED", "Un autre fil Discord est déjà associé à cette commande.");
  }
  async archiveForBot(orderId: string) {
    const order = await ordersRepository.findById(orderId);
    if (!order) throw new Error("Commande introuvable.");
    if (order.status !== "COMPLETED") {
      throw new Error("Seule une commande terminée peut être archivée.");
    }
    if (order.archivedAt) return order; // Idempotent si la réponse API précédente a été perdue.
    const archived = await ordersRepository.markArchived(orderId);
    if (!archived) throw new Error("La commande n’est plus terminée; archivage refusé.");
    return archived;
  }
  async internalActiveOrdersForBot() {
    const { Order } = await import("./factions.model");
    return Order.find({
      discordThreadId: { $exists: true, $ne: "" },
      archivedAt: { $exists: false },
      status: { $nin: ["REFUSED", "CANCELLED"] },
    }).sort({ updatedAt: -1 }).limit(100).lean();
  }

  async internalOrdersForBot() {
    const orders = (await OrderModelForBot()).filter((o) => !o.discordThreadId);
    const users = await User.find({ _id: { $in: orders.map((o) => o.requesterId) } }).select("_id profile discord").lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    return orders.map((order) => {
      const user = byId.get(order.requesterId);
      return {
        ...order,
        requester: user ? { id: String(user._id), username: user.profile?.username, displayName: user.profile?.displayName, discordId: user.discord?.discordId, discordUsername: user.discord?.username } : undefined,
      };
    });
  }
  async updateFaction(user: AuthenticatedUser, factionId: string, data: Partial<FactionConfigData>) {
    if (user.role !== UserRole.OWNER) throw new Error("Seul le propriétaire peut modifier la configuration des factions.");
    const allowed: Partial<FactionConfigData> = {};
    for (const key of ["name", "shortName", "description", "icon", "leaderRoleId", "memberRoleIds", "orderChannelId", "enabled"] as const) if (data[key] !== undefined) (allowed as any)[key] = data[key];
    return factionsRepository.update(factionId, allowed);
  }
}

async function OrderModelForBot() {
  const { Order } = await import("./factions.model");
  return Order.find({ discordThreadId: { $exists: false }, status: { $nin: ["CANCELLED", "REFUSED"] } }).sort({ createdAt: 1 }).limit(50).lean();
}

export const factionsService = new FactionsService();
