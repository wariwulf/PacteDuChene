import { DiscordOrderPanel, Faction, FactionOrderCounter, Order } from "./factions.model";
import type { FactionId, FactionConfigData, OrderDocumentData, OrderStatus } from "./factions.types";

export class FactionsRepository {
  async findAll() { return Faction.find({ enabled: true } as any).sort({ name: 1 }).lean(); }
  async findById(factionId: string) { return Faction.findOne({ factionId } as any).lean(); }
  async upsert(config: FactionConfigData) { return Faction.findOneAndUpdate({ factionId: config.factionId } as any, { $setOnInsert: config }, { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }).lean(); }
  async update(factionId: string, data: Partial<FactionConfigData>) { return Faction.findOneAndUpdate({ factionId } as any, { $set: data }, { returnDocument: "after" }).lean(); }
}

export class OrdersRepository {
  async reserveSequenceNumber(factionId: FactionId): Promise<number> {
    // $inc est atomique. Une course lors de la toute première insertion du
    // compteur peut produire E11000 sur son _id : on relit alors le compteur
    // existant et l'incrémente sans upsert. Aucun numéro réservé n'est annulé.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const counter = await FactionOrderCounter.findOneAndUpdate(
          { _id: factionId },
          { $inc: { value: 1 } },
          { upsert: true, returnDocument: "after" },
        ).lean();
        if (counter && Number.isSafeInteger(counter.value) && counter.value > 0) {
          return counter.value;
        }
        throw new Error(`Impossible de réserver un numéro pour la faction ${factionId}.`);
      } catch (error) {
        const isDuplicateKey = Boolean(
          error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000,
        );
        if (!isDuplicateKey || attempt === 2) throw error;

        const counter = await FactionOrderCounter.findOneAndUpdate(
          { _id: factionId },
          { $inc: { value: 1 } },
          { returnDocument: "after" },
        ).lean();
        if (counter && Number.isSafeInteger(counter.value) && counter.value > 0) {
          return counter.value;
        }
      }
    }
    throw new Error(`Impossible de réserver un numéro pour la faction ${factionId}.`);
  }

  async create(data: OrderDocumentData) { return Order.create(data); }
  async findById(orderId: string) { return Order.findOne({ orderId }).lean(); }
  async findForFaction(factionId: FactionId) { return Order.find({ factionId }).sort({ createdAt: -1 }).lean(); }
  async findVisibleForMember(factionIds: FactionId[], memberId: string) {
    return Order.find({ factionId: { $in: factionIds }, $or: [{ visibility: "PUBLIC" }, { requesterId: memberId }] }).sort({ createdAt: -1 }).lean();
  }
  async findForRequester(requesterId: string) { return Order.find({ requesterId }).sort({ createdAt: -1 }).lean(); }
  async updateStatus(orderId: string, expectedStatus: OrderStatus, status: OrderStatus, statusMessage?: string) {
    return Order.findOneAndUpdate(
      {
        orderId,
        status: expectedStatus,
        $or: [{ archivedAt: { $exists: false } }, { archivedAt: null }],
      },
      {
        $set: {
          status,
          statusMessage,
          ...(status === "COMPLETED"
            ? { completedAt: new Date(), deliveredAt: new Date() }
            : {}),
        },
      },
      { returnDocument: "after" },
    ).lean();
  }

  async findByDiscordChannelId(channelId: string) {
    return Order.findOne({ discordThreadId: channelId }).lean();
  }

  async claim(orderId: string, memberId: string, displayName: string) {
    return Order.findOneAndUpdate(
      {
        orderId,
        status: "PENDING",
        $or: [
          { assignedToId: { $exists: false } },
          { assignedToId: null },
          { assignedToId: "" },
          { assignedToId: memberId },
        ],
      },
      { $set: { assignedToId: memberId, assignedToName: displayName } },
      { returnDocument: "after" },
    ).lean();
  }

  async transitionStatus(
    orderId: string,
    expectedStatus: OrderStatus,
    nextStatus: OrderStatus,
    requiredAssigneeId?: string,
  ) {
    return Order.findOneAndUpdate(
      {
        orderId,
        status: expectedStatus,
        ...(requiredAssigneeId ? { assignedToId: requiredAssigneeId } : {}),
      },
      {
        $set: {
          status: nextStatus,
          ...(nextStatus === "COMPLETED"
            ? { completedAt: new Date(), deliveredAt: new Date() }
            : {}),
        },
      },
      { returnDocument: "after" },
    ).lean();
  }

  async markArchived(orderId: string) {
    return Order.findOneAndUpdate(
      { orderId, status: "COMPLETED" },
      { $set: { archivedAt: new Date() } },
      { returnDocument: "after" },
    ).lean();
  }
  async attachDiscord(orderId: string, discordParentChannelId: string, discordThreadId: string, discordMessageId: string) {
    return Order.findOneAndUpdate(
      {
        orderId,
        $or: [
          { discordThreadId: { $exists: false } },
          { discordThreadId: null },
          { discordThreadId: "" },
          { discordThreadId },
        ],
      },
      { $set: { discordParentChannelId, discordThreadId, discordMessageId } },
      { returnDocument: "after" },
    ).lean();
  }
}

export class DiscordOrderPanelRepository {
  async get() {
    return DiscordOrderPanel.findOne({ _id: "order-panel" }).lean();
  }

  async claim(channelId: string, leaseToken: string, now = new Date(), leaseMs = 300_000) {
    try {
      return await DiscordOrderPanel.findOneAndUpdate(
        {
          _id: "order-panel",
          $or: [
            { leaseUntil: { $exists: false } },
            { leaseUntil: { $lte: now } },
            { leaseToken },
          ],
        },
        {
          $set: { channelId, leaseToken, leaseUntil: new Date(now.getTime() + leaseMs) },
          $setOnInsert: { _id: "order-panel" },
        },
        { upsert: true, returnDocument: "after" },
      ).lean();
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === 11000) {
        return null;
      }
      throw error;
    }
  }

  async complete(channelId: string, messageId: string, leaseToken: string) {
    return DiscordOrderPanel.findOneAndUpdate(
      { _id: "order-panel", leaseToken },
      {
        $set: { channelId, messageId },
        $unset: { leaseToken: 1, leaseUntil: 1 },
      },
      { returnDocument: "after" },
    ).lean();
  }

  async release(leaseToken: string) {
    return DiscordOrderPanel.findOneAndUpdate(
      { _id: "order-panel", leaseToken },
      { $unset: { leaseToken: 1, leaseUntil: 1 } },
      { returnDocument: "after" },
    ).lean();
  }
}

export const factionsRepository = new FactionsRepository();
export const ordersRepository = new OrdersRepository();
export const discordOrderPanelRepository = new DiscordOrderPanelRepository();
