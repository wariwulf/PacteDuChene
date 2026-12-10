import { promises as fs } from "fs";
import path from "path";
import mongoose from "mongoose";
import type { ClientSession } from "mongoose";
import { QuestsRepository } from "./quests.repository";
import { EconomyService } from "../economy/economy.service";
import { AchievementsService } from "../achievements/achievements.service";
import { LevelsService } from "../levels/levels.service";
import { isTransactionsUnsupported } from "./quests.transaction-errors";
import {
  GameEvent,
} from "../events/events.types";
import type { QuestCategory } from "./quests.types";

const QUEST_CATEGORIES: readonly QuestCategory[] = [
  "MAIN",
  "SECONDARY",
  "BROTHERHOOD",
  "GUILD",
  "DOMAIN",
];

function isQuestCategory(value: unknown): value is QuestCategory {
  return (
    typeof value === "string" &&
    QUEST_CATEGORIES.includes(value as QuestCategory)
  );
}

function resolveQuestUpload(url: string) {
  const match = /^\/uploads\/(quests|quest-submissions)\/([^/\\?#]+)$/.exec(url);
  if (!match) return null;

  const [, directory, fileName] = match;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(fileName) || fileName === "." || fileName === "..") {
    return null;
  }

  const allowedRoot = path.resolve(process.cwd(), "uploads", directory);
  const filePath = path.resolve(allowedRoot, fileName);
  if (path.dirname(filePath) !== allowedRoot) return null;

  return {
    filePath,
    directory,
    allowedRoot,
    kind: directory === "quest-submissions" ? "submission" as const : "quest-media" as const,
  };
}

async function withOptionalMongoTransaction(
  transactionalWork: (session: ClientSession) => Promise<void>,
  fallbackWork: () => Promise<void>,
) {
  const session = await mongoose.startSession();
  try {
    try {
      await session.withTransaction(() => transactionalWork(session));
    } catch (error) {
      if (!isTransactionsUnsupported(error)) throw error;
      await fallbackWork();
    }
  } finally {
    await session.endSession();
  }
}

async function cleanupQuestUploadFiles(
  fileUrls: string[],
  processedFileUrls: string[],
  findReferences: (url: string, kind: "quest-media" | "submission") => Promise<unknown>,
  markProcessed: (url: string, skipped?: boolean) => Promise<unknown>,
) {
  const processed = new Set(processedFileUrls);
  for (const url of fileUrls) {
    if (processed.has(url)) continue;

    const target = resolveQuestUpload(url);
    if (!target) {
      await markProcessed(url, true);
      continue;
    }
    if (await findReferences(url, target.kind)) {
      await markProcessed(url, true);
      continue;
    }

    try {
      const [rootRealPath, fileInfo] = await Promise.all([
        fs.realpath(target.allowedRoot),
        fs.lstat(target.filePath),
      ]);
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) {
        await markProcessed(url, true);
        continue;
      }

      const fileRealPath = await fs.realpath(target.filePath);
      const rootPrefix = `${rootRealPath}${path.sep}`;
      if (!fileRealPath.startsWith(rootPrefix)) {
        await markProcessed(url, true);
        continue;
      }

      await fs.unlink(fileRealPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Suppression de fichier interrompue ; relancez l'opération pour reprendre : ${url}`);
      }
    }

    await markProcessed(url);
  }
}

export class QuestsService {
  constructor(
    private readonly questsRepository =
      new QuestsRepository(),

    private readonly economyService =
      new EconomyService(),

    private readonly achievementsService =
      new AchievementsService(),

    private readonly levelsService =
      new LevelsService()
  ) {}

  // =========================================================
  // QUÊTES
  // =========================================================

  async getQuests() {
    return this.questsRepository.findAll();
  }

  async getQuest(
    questId: string,
    includeDeleted = false
  ) {
    const quest =
      await this.questsRepository.findByQuestId(
        questId,
        includeDeleted
      );

    if (!quest) {
      throw new Error(
        "Quête introuvable."
      );
    }

    return quest;
  }

  // =========================================================
  // QUÊTES UTILISATEUR
  // =========================================================

  async getUserQuests(
    userId: string,
    includeDeleted = false
  ) {
    return this.questsRepository.findUserQuests(
      userId,
      includeDeleted
    );
  }

  async getDeletedQuests() {
    return this.questsRepository.findDeleted();
  }

  async getSuspendedQuests() {
    return this.questsRepository.findSuspended();
  }

  async getPendingPermanentDeletions() {
    return this.questsRepository.findPendingPermanentDeletions();
  }

  async updateQuestImage(questId: string, imageUrl: string) {
    const quest = await this.questsRepository.updateQuestImage(questId, imageUrl);

    if (!quest) {
      throw new Error("Quête introuvable.");
    }

    return quest;
  }

  async updateQuestStepImage(
    questId: string,
    stepId: string,
    imageUrl: string
  ) {
    const quest = await this.questsRepository.updateStepImage(
      questId,
      stepId,
      imageUrl
    );

    if (!quest) {
      throw new Error("Quête ou étape introuvable.");
    }

    return quest;
  }

  // =========================================================
  // ÉTAPES
  // =========================================================

  /**
   * Une étape historique qui ne possède pas encore le champ
   * requiresPreviousStep est considérée comme dépendante de la précédente.
   * Cela permet de conserver le comportement attendu pour les quêtes déjà
   * créées avant l'ajout de cette fonctionnalité.
   */
  private stepRequiresPrevious(step: { requiresPreviousStep?: boolean }) {
    return step.requiresPreviousStep !== false;
  }

  private isStepCompleted(
    step: { objectives: { objectiveId: string; target: number; requiresProof?: boolean }[] },
    userQuest: { objectives: { objectiveId: string; current: number; validationStatus?: string }[] }
  ) {
    return step.objectives.length > 0 && step.objectives.every((objective) => {
      const progress = userQuest.objectives.find(
        (item) => item.objectiveId === objective.objectiveId
      );

      if (!progress || progress.current < objective.target) {
        return false;
      }

      return objective.requiresProof !== true || progress.validationStatus === "approved";
    });
  }

  private isStepUnlocked(
    quest: { steps?: { requiresPreviousStep?: boolean; objectives: { objectiveId: string; target: number; requiresProof?: boolean }[] }[] },
    userQuest: { objectives: { objectiveId: string; current: number; validationStatus?: string }[] },
    stepIndex: number
  ) {
    if (stepIndex <= 0) return true;

    const step = quest.steps?.[stepIndex];
    if (!step || !this.stepRequiresPrevious(step)) return true;

    const previousStep = quest.steps?.[stepIndex - 1];
    return previousStep ? this.isStepCompleted(previousStep, userQuest) : true;
  }

  private isObjectiveUnlocked(
    quest: { steps?: { stepId: string; requiresPreviousStep?: boolean; objectives: { objectiveId: string; target: number; requiresProof?: boolean }[] }[] },
    userQuest: { objectives: { objectiveId: string; current: number; validationStatus?: string }[] },
    objectiveId: string
  ) {
    const stepIndex = (quest.steps ?? []).findIndex((step) =>
      step.objectives.some((objective) => objective.objectiveId === objectiveId)
    );

    // Objectifs d'anciennes quêtes non regroupés dans steps : aucun verrou
    // supplémentaire n'est appliqué.
    if (stepIndex < 0) return true;

    return this.isStepUnlocked(quest, userQuest, stepIndex);
  }

  // =========================================================
  // CRÉATION
  // =========================================================

  async createQuest(data: {
    questId: string;
    name: string;
    category?: QuestCategory;
    description?: string;
    imageUrl?: string;
    difficulty?: number;

    prerequisites?: string[];

    steps?: {
      stepId: string;
      name: string;
      description?: string;
      imageUrl?: string;
      difficulty: number;
      /** Par défaut, une étape (hors première) dépend de la précédente. */
      requiresPreviousStep?: boolean;
      objectives: {
        objectiveId: string;
        name: string;
        description?: string;
        target: number;
        eventType?: string;
        eventTargetId?: string;
        requiresProof?: boolean;
      }[];
    }[];

    objectives: {
      objectiveId: string;
      name: string;
      description?: string;
      target: number;
      eventType?: string;
      eventTargetId?: string;
      requiresProof?: boolean;
    }[];

    rewardXp: number;
    rewardCurrencyId?: string;
    rewardAmount: number;
    rewardAchievementId?: string;

    enabled?: boolean;
  }) {
    const category = data.category ?? "MAIN";

    if (!isQuestCategory(category)) {
      throw new Error("La catégorie de la quête est invalide.");
    }

    const existing =
      await this.questsRepository.findByQuestId(
        data.questId
      );

    if (await this.questsRepository.findPermanentDeletionJob(data.questId)) {
      throw new Error("Cet identifiant a déjà été supprimé définitivement et ne peut pas être réutilisé.");
    }

    if (existing) {
      throw new Error(
        "Cette quête existe déjà."
      );
    }

    if (
      !data.questId ||
      !data.questId.trim()
    ) {
      throw new Error(
        "L'identifiant de la quête est obligatoire."
      );
    }

    if (
      !data.name ||
      !data.name.trim()
    ) {
      throw new Error(
        "Le nom de la quête est obligatoire."
      );
    }

    if (
      !Array.isArray(data.objectives) ||
      data.objectives.length === 0
    ) {
      throw new Error(
        "Une quête doit posséder au moins un objectif."
      );
    }

    for (const objective of data.objectives) {
      if (
        !objective.objectiveId ||
        !objective.objectiveId.trim()
      ) {
        throw new Error(
          "Chaque objectif doit posséder un identifiant."
        );
      }

      if (
        !objective.name ||
        !objective.name.trim()
      ) {
        throw new Error(
          "Chaque objectif doit posséder un nom."
        );
      }

      if (
        typeof objective.target !== "number" ||
        objective.target <= 0
      ) {
        throw new Error(
          "La cible d'un objectif doit être supérieure à zéro."
        );
      }
    }

    if (
      data.difficulty !== undefined &&
      (!Number.isInteger(data.difficulty) ||
        data.difficulty < 1 ||
        data.difficulty > 5)
    ) {
      throw new Error(
        "La difficulté de la quête doit être comprise entre 1 et 5."
      );
    }

    if (data.steps !== undefined) {
      if (!Array.isArray(data.steps) || data.steps.length === 0) {
        throw new Error("Une quête doit posséder au moins une étape.");
      }

      const stepIds = new Set<string>();
      const objectiveIds = new Set<string>();

      for (const step of data.steps) {
        if (!step.stepId?.trim() || !step.name?.trim()) {
          throw new Error("Chaque étape doit posséder un identifiant et un nom.");
        }

        if (stepIds.has(step.stepId)) {
          throw new Error(`L'identifiant d'étape "${step.stepId}" est dupliqué.`);
        }
        stepIds.add(step.stepId);

        if (
          step.requiresPreviousStep !== undefined &&
          typeof step.requiresPreviousStep !== "boolean"
        ) {
          throw new Error(
            `La dépendance de l'étape "${step.name}" doit être booléenne.`
          );
        }

        if (
          !Number.isInteger(step.difficulty) ||
          step.difficulty < 1 ||
          step.difficulty > 5
        ) {
          throw new Error(
            `La difficulté de l'étape "${step.name}" doit être comprise entre 1 et 5.`
          );
        }

        if (!Array.isArray(step.objectives) || step.objectives.length === 0) {
          throw new Error(`L'étape "${step.name}" doit posséder au moins un objectif.`);
        }

        for (const objective of step.objectives) {
          if (objectiveIds.has(objective.objectiveId)) {
            throw new Error(
              `L'identifiant d'objectif "${objective.objectiveId}" est dupliqué.`
            );
          }
          objectiveIds.add(objective.objectiveId);
        }
      }
    }

    if (
      typeof data.rewardXp !== "number" ||
      data.rewardXp < 0
    ) {
      throw new Error(
        "La récompense XP ne peut pas être négative."
      );
    }

    if (
      typeof data.rewardAmount !== "number" ||
      data.rewardAmount < 0
    ) {
      throw new Error(
        "La récompense monétaire ne peut pas être négative."
      );
    }

    // =======================================================
    // VALIDATION DES RÉCOMPENSES
    // =======================================================

    if (
      data.rewardAchievementId
    ) {
      const achievement =
        await this.achievementsService.getAchievement(
          data.rewardAchievementId
        );

      if (!achievement) {
        throw new Error(
          `Le succès "${data.rewardAchievementId}" est introuvable.`
        );
      }
    }

    const prerequisites = data.prerequisites ?? [];

    if (prerequisites.includes(data.questId)) {
      throw new Error(
        "Une quête ne peut pas avoir elle-même comme prérequis."
      );
    }

    const uniquePrerequisites = new Set(prerequisites);

    if (uniquePrerequisites.size !== prerequisites.length) {
      throw new Error(
        "Les prérequis d'une quête doivent être uniques."
      );
    }

    for (const prerequisiteId of prerequisites) {
      const prerequisite =
        await this.questsRepository.findByQuestId(
          prerequisiteId
        );

      if (!prerequisite) {
        throw new Error(
          `La quête prérequise "${prerequisiteId}" est introuvable.`
        );
      }
    }

    return this.questsRepository.create({
      ...data,
      category,
      prerequisites,
    });
  }
  
  async handleGameEvent(event: GameEvent) {
    const userQuests =
      await this.getUserQuests(event.userId);

    for (const userQuest of userQuests) {
      if (userQuest.status !== "active") {
        continue;
      }

      const quest = await this.getQuest(
        userQuest.questId
      );

      if (!quest) {
        continue;
      }

      for (const objective of quest.objectives) {
        if (
          objective.eventType !== event.type
        ) {
          continue;
        }

        if (
          objective.eventTargetId &&
          objective.eventTargetId !== event.targetId
        ) {
          continue;
        }

        const amount = event.quantity ?? 1;

        // Un objectif nécessitant une preuve ne peut pas être
        // validé par un événement automatique (bot / activité de jeu).
        // Le membre doit fournir une preuve et un ADMIN/OWNER doit
        // la valider manuellement.
        if (objective.requiresProof === true) {
          continue;
        }

        // Un événement ne doit jamais faire progresser une étape encore verrouillée.
        // On l'ignore simplement : elle sera prise en compte lorsqu'elle deviendra
        // effectivement accessible.
        if (!this.isObjectiveUnlocked(quest, userQuest, objective.objectiveId)) {
          continue;
        }

        await this.updateProgress(
          event.userId,
          quest.questId,
          objective.objectiveId,
          amount
        );
      }
    }
  }


  // =========================================================
  // MODIFICATION
  // =========================================================

  async updateQuest(
    questId: string,
    data: {
      name?: string;
      category?: QuestCategory;
      description?: string;
      imageUrl?: string;
      difficulty?: number;
      prerequisites?: string[];

      steps?: {
        stepId: string;
        name: string;
        description?: string;
        imageUrl?: string;
        difficulty: number;
        /** Par défaut, une étape (hors première) dépend de la précédente. */
        requiresPreviousStep?: boolean;
        objectives: {
          objectiveId: string;
          name: string;
          description?: string;
          target: number;
          eventType?: string;
          eventTargetId?: string;
        requiresProof?: boolean;
        }[];
      }[];

      objectives?: {
        objectiveId: string;
        name: string;
        description?: string;
        target: number;
        eventType?: string;
        eventTargetId?: string;
        requiresProof?: boolean;
      }[];

      rewardXp?: number;
      rewardCurrencyId?: string;
      rewardAmount?: number;
      rewardAchievementId?: string;

      enabled?: boolean;
    }
  ) {
    const existing =
      await this.questsRepository.findByQuestId(
        questId
      );

    if (!existing) {
      throw new Error(
        "Quête introuvable."
      );
    }

    if (
      data.category !== undefined &&
      !isQuestCategory(data.category)
    ) {
      throw new Error("La catégorie de la quête est invalide.");
    }

    if (
      data.name !== undefined &&
      !data.name.trim()
    ) {
      throw new Error(
        "Le nom de la quête ne peut pas être vide."
      );
    }

    if (
      data.objectives !== undefined
    ) {
      if (
        !Array.isArray(data.objectives) ||
        data.objectives.length === 0
      ) {
        throw new Error(
          "Une quête doit posséder au moins un objectif."
        );
      }

      for (const objective of data.objectives) {
        if (
          !objective.objectiveId ||
          !objective.objectiveId.trim()
        ) {
          throw new Error(
            "Chaque objectif doit posséder un identifiant."
          );
        }

        if (
          !objective.name ||
          !objective.name.trim()
        ) {
          throw new Error(
            "Chaque objectif doit posséder un nom."
          );
        }

        if (
          typeof objective.target !== "number" ||
          objective.target <= 0
        ) {
          throw new Error(
            "La cible d'un objectif doit être supérieure à zéro."
          );
        }
      }
    }

    if (
      data.rewardXp !== undefined &&
      (
        typeof data.rewardXp !== "number" ||
        data.rewardXp < 0
      )
    ) {
      throw new Error(
        "La récompense XP ne peut pas être négative."
      );
    }

    if (
      data.rewardAmount !== undefined &&
      (
        typeof data.rewardAmount !== "number" ||
        data.rewardAmount < 0
      )
    ) {
      throw new Error(
        "La récompense monétaire ne peut pas être négative."
      );
    }

    if (
      data.difficulty !== undefined &&
      (!Number.isInteger(data.difficulty) ||
        data.difficulty < 1 ||
        data.difficulty > 5)
    ) {
      throw new Error(
        "La difficulté de la quête doit être comprise entre 1 et 5."
      );
    }

    if (data.steps !== undefined) {
      if (!Array.isArray(data.steps) || data.steps.length === 0) {
        throw new Error("Une quête doit posséder au moins une étape.");
      }

      const stepIds = new Set<string>();
      const objectiveIds = new Set<string>();

      for (const step of data.steps) {
        if (!step.stepId?.trim() || !step.name?.trim()) {
          throw new Error("Chaque étape doit posséder un identifiant et un nom.");
        }

        if (stepIds.has(step.stepId)) {
          throw new Error(`L'identifiant d'étape "${step.stepId}" est dupliqué.`);
        }
        stepIds.add(step.stepId);

        if (
          step.requiresPreviousStep !== undefined &&
          typeof step.requiresPreviousStep !== "boolean"
        ) {
          throw new Error(
            `La dépendance de l'étape "${step.name}" doit être booléenne.`
          );
        }

        if (
          !Number.isInteger(step.difficulty) ||
          step.difficulty < 1 ||
          step.difficulty > 5
        ) {
          throw new Error(
            `La difficulté de l'étape "${step.name}" doit être comprise entre 1 et 5.`
          );
        }

        if (!Array.isArray(step.objectives) || step.objectives.length === 0) {
          throw new Error(`L'étape "${step.name}" doit posséder au moins un objectif.`);
        }

        for (const objective of step.objectives) {
          if (objectiveIds.has(objective.objectiveId)) {
            throw new Error(
              `L'identifiant d'objectif "${objective.objectiveId}" est dupliqué.`
            );
          }
          objectiveIds.add(objective.objectiveId);
        }
      }
    }

    // Valeurs finales après modification
    const finalCurrencyId =
      data.rewardCurrencyId !== undefined
        ? data.rewardCurrencyId
        : existing.rewardCurrencyId;

    const finalRewardAmount =
      data.rewardAmount !== undefined
        ? data.rewardAmount
        : existing.rewardAmount;

    const finalAchievementId =
      data.rewardAchievementId !== undefined
        ? data.rewardAchievementId
        : existing.rewardAchievementId;

    // =======================================================
    // VALIDATION SUCCÈS
    // =======================================================

    if (finalAchievementId) {
      const achievement =
        await this.achievementsService.getAchievement(
          finalAchievementId
        );

      if (!achievement) {
        throw new Error(
          `Le succès "${finalAchievementId}" est introuvable.`
        );
      }
    }

    if (data.prerequisites !== undefined) {
      const prerequisites = data.prerequisites;

      if (prerequisites.includes(questId)) {
        throw new Error(
          "Une quête ne peut pas avoir elle-même comme prérequis."
        );
      }

      const uniquePrerequisites = new Set(prerequisites);

      if (uniquePrerequisites.size !== prerequisites.length) {
        throw new Error(
          "Les prérequis d'une quête doivent être uniques."
        );
      }

      for (const prerequisiteId of prerequisites) {
        const prerequisite =
          await this.questsRepository.findByQuestId(
            prerequisiteId
          );

        if (!prerequisite) {
          throw new Error(
            `La quête prérequise "${prerequisiteId}" est introuvable.`
          );
        }
      }
    }

    const quest =
      await this.questsRepository.update(
        questId,
        data
      );

    if (!quest) {
      throw new Error(
        "Impossible de modifier la quête."
      );
    }

    return quest;
  }

  async adminValidateObjective(
    _userId: string,
    _questId: string,
    _objectiveId: string
  ) {
    throw new Error(
      "La validation d'un objectif nécessitant une preuve doit être effectuée depuis une soumission de preuve."
    );
  }

  async adminCompleteQuest(
    userId: string,
    questId: string
  ) {
    const quest = await this.getQuest(questId);

    if (!quest) {
      throw new Error("Quête introuvable.");
    }

    for (const objective of quest.objectives) {
      await this.updateProgress(
        userId,
        questId,
        objective.objectiveId,
        objective.target,
        true
      );
    }

    return this.completeQuest(
      userId,
      questId
    );
  }

  // =========================================================
  // SUPPRESSION
  // =========================================================

  async archiveQuest(questId: string) {
    const existing =
      await this.questsRepository.findByQuestId(
        questId
      );

    if (!existing) {
      throw new Error(
        "Quête introuvable."
      );
    }

    const archived =
      await this.questsRepository.softDelete(
        questId
      );

    if (!archived) {
      throw new Error(
        "Impossible d'archiver la quête."
      );
    }

    return archived;
  }

  async deleteQuest(questId: string) {
    const job = await this.questsRepository.preparePermanentDeletion(questId);
    if (!job) throw new Error("Quête introuvable.");
    if (job.status === "completed") {
      return { questId, skippedFiles: job.skippedFileUrls.length };
    }

    await withOptionalMongoTransaction(
      (session) => this.questsRepository.deleteQuestData(questId, session),
      () => this.questsRepository.deleteQuestData(questId),
    );

    const deletion = await this.questsRepository.findPermanentDeletionJob(questId);
    if (!deletion) throw new Error("Le manifeste de suppression a disparu.");
    await cleanupQuestUploadFiles(
      deletion.fileUrls,
      deletion.processedFileUrls,
      (url, kind) => this.questsRepository.findFileReferences(url, kind),
      (url, skipped) => this.questsRepository.markDeletionFileProcessed(questId, url, skipped),
    );

    const completed = await this.questsRepository.completePermanentDeletion(questId);
    if (!completed) throw new Error("Impossible de finaliser le nettoyage de la quête.");

    return { questId, skippedFiles: completed.skippedFileUrls.length };
  }

  async suspendQuest(questId: string) {
    const job = await this.questsRepository.prepareQuestSuspension(questId);
    if (!job) throw new Error("Quête introuvable ou déjà suspendue.");
    if (job.status === "completed") {
      return { questId, skippedFiles: job.skippedFileUrls.length };
    }

    await withOptionalMongoTransaction(
      (session) => this.questsRepository.resetSuspendedQuestData(questId, session),
      () => this.questsRepository.resetSuspendedQuestData(questId),
    );

    const suspension = await this.questsRepository.findSuspensionJob(questId);
    if (!suspension) throw new Error("Le manifeste de suspension a disparu.");

    await cleanupQuestUploadFiles(
      suspension.fileUrls,
      suspension.processedFileUrls,
      (url, kind) => this.questsRepository.findFileReferences(url, kind),
      (url, skipped) => this.questsRepository.markSuspensionFileProcessed(questId, url, skipped),
    );

    await withOptionalMongoTransaction(
      async (session) => {
        const completed = await this.questsRepository.completeSuspension(questId, session);
        if (!completed) throw new Error("Impossible de finaliser la suspension de la quête.");
      },
      async () => {
        const completed = await this.questsRepository.completeSuspension(questId);
        if (!completed) throw new Error("Impossible de finaliser la suspension de la quête.");
      },
    );

    const completed = await this.questsRepository.findSuspensionJob(questId);
    if (!completed) throw new Error("Impossible de finaliser le manifeste de suspension.");
    return { questId, skippedFiles: completed.skippedFileUrls.length };
  }

  async reactivateQuest(questId: string) {
    const reactivated = await this.questsRepository.reactivateQuest(questId);
    if (!reactivated) throw new Error("Quête suspendue introuvable ou opération de remise à zéro en cours.");
    return reactivated;
  }

  async restoreQuest(
    questId: string
  ) {
    const existing =
      await this.questsRepository.findByQuestId(
        questId,
        true
      );

    if (!existing) {
      throw new Error(
        "Quête introuvable."
      );
    }

    if (!existing.deletedAt) {
      throw new Error(
        "Cette quête n'est pas supprimée."
      );
    }

    const restored =
      await this.questsRepository.restore(
        questId
      );

    if (!restored) {
      throw new Error(
        "Impossible de restaurer la quête."
      );
    }

    return restored;
  }

  // =========================================================
  // QUÊTES UTILISATEUR
  // =========================================================

  async startQuest(
    userId: string,
    questId: string
  ) {
    const quest =
      await this.questsRepository.findByQuestId(
        questId
      );

    if (!quest) {
      throw new Error(
        "Quête introuvable."
      );
    }

    if (!quest.enabled) {
      throw new Error(
        "Cette quête est actuellement désactivée."
      );
    }

    const existing =
      await this.questsRepository.findUserQuest(
        userId,
        questId
      );

    if (existing) {
      throw new Error(
        "Cette quête a déjà été commencée par ce membre."
      );
    }

    // =========================================================
    // VÉRIFICATION DES PRÉREQUIS
    // =========================================================

    const prerequisites =
      quest.prerequisites ?? [];

    if (prerequisites.length > 0) {
      const userQuests =
        await this.questsRepository.findUserQuests(
          userId
        );

      const completedQuestIds =
        new Set(
          userQuests
            .filter(
              (userQuest) =>
                userQuest.status ===
                "completed"
            )
            .map(
              (userQuest) =>
                userQuest.questId
            )
        );

      const missingPrerequisites =
        prerequisites.filter(
          (prerequisiteId) =>
            !completedQuestIds.has(
              prerequisiteId
            )
        );

      if (
        missingPrerequisites.length > 0
      ) {
        throw new Error(
          `Cette quête nécessite d'abord de terminer : ${missingPrerequisites.join(", ")}.`
        );
      }
    }

    // =========================================================
    // INITIALISATION DES OBJECTIFS
    // =========================================================

    const objectives =
      quest.objectives.map(
        (objective) => ({
          objectiveId: objective.objectiveId,
          current: 0,
          validationStatus: (
            objective.requiresProof
              ? "not_submitted"
              : "not_required"
          ) as "not_required" | "not_submitted",
        })
      );

    return this.questsRepository.startQuest(
      userId,
      questId,
      objectives
    );
  }

  // =========================================================
  // PROGRESSION
  // =========================================================

  async updateProgress(
    userId: string,
    questId: string,
    objectiveId: string,
    amount: number,
    ignoreStepLocks = false
  ) {
    if (
      typeof amount !== "number" ||
      amount <= 0
    ) {
      throw new Error(
        "La progression doit être supérieure à zéro."
      );
    }

    const quest =
      await this.questsRepository.findByQuestId(
        questId
      );

    if (!quest) {
      throw new Error(
        "Quête introuvable."
      );
    }

    const userQuest =
      await this.questsRepository.findUserQuest(
        userId,
        questId
      );

    if (!userQuest) {
      throw new Error(
        "Cette quête n'a pas encore été commencée."
      );
    }

    if (
      userQuest.status ===
      "completed"
    ) {
      throw new Error(
        "Cette quête est déjà terminée."
      );
    }

    const objective =
      quest.objectives.find(
        (item) =>
          item.objectiveId ===
          objectiveId
      );

    if (!objective) {
      throw new Error(
        "Objectif introuvable."
      );
    }

    const userObjective =
      userQuest.objectives.find(
        (item) =>
          item.objectiveId ===
          objectiveId
      );

    if (!userObjective) {
      throw new Error(
        "Progression de l'objectif introuvable."
      );
    }

    if (!ignoreStepLocks && !this.isObjectiveUnlocked(quest, userQuest, objectiveId)) {
      throw new Error(
        "Cet objectif est verrouillé. Terminez d'abord l'étape précédente."
      );
    }

    // Les objectifs nécessitant une preuve ne sont jamais incrémentés
    // automatiquement. Leur progression reste à 0 jusqu'à la validation
    // manuelle d'une preuve par un ADMIN/OWNER.
    if (objective.requiresProof === true) {
      if (!userObjective.validationStatus) {
        userObjective.validationStatus = "not_submitted";
        await userQuest.save();
      }

      return userQuest;
    }

    userObjective.current = Math.min(
      userObjective.current + amount,
      objective.target
    );
    userObjective.validationStatus = "not_required";

    await userQuest.save();

    return userQuest;
  }

  // =========================================================
  // TERMINER UNE QUÊTE
  // =========================================================


  // =========================================================
  // TERMINER UNE QUÊTE
  // =========================================================

  async completeQuest(
    userId: string,
    questId: string
  ) {
    const quest = await this.questsRepository.findByQuestId(questId);

    if (!quest) {
      throw new Error("Quête introuvable.");
    }

    const userQuest = await this.questsRepository.findUserQuest(
      userId,
      questId
    );

    if (!userQuest) {
      throw new Error("Cette quête n'a pas été commencée.");
    }

    if (userQuest.status === "completed") {
      throw new Error("Cette quête est déjà terminée.");
    }

    // Tous les objectifs doivent avoir atteint leur cible.
    // Seuls les objectifs nécessitant une preuve doivent être approuvés.
    for (const objective of quest.objectives) {
      const progress = userQuest.objectives.find(
        (item) => item.objectiveId === objective.objectiveId
      );

      if (!progress || progress.current < objective.target) {
        throw new Error(
          `L'objectif "${objective.name}" n'est pas terminé.`
        );
      }

      if (
        objective.requiresProof === true &&
        progress.validationStatus !== "approved"
      ) {
        throw new Error(
          `L'objectif "${objective.name}" doit être validé par un administrateur.`
        );
      }
    }

    // Verrou atomique pour empêcher une double attribution des récompenses.
    const locked = await this.questsRepository.lockQuestCompletion(
      userId,
      questId
    );

    if (!locked) {
      throw new Error(
        "La validation de cette quête est déjà en cours."
      );
    }

    try {
      let level = null;

      if (quest.rewardXp > 0) {
        level = await this.levelsService.addXp(
          userId,
          quest.rewardXp,
          "QUEST",
          `Récompense de la quête : ${quest.name}`,
          questId
        );
      }

      let balances = null;

      if (
        quest.rewardCurrencyId &&
        quest.rewardAmount > 0
      ) {
        balances = await this.economyService.addReward(
          userId,
          quest.rewardCurrencyId,
          quest.rewardAmount,
          "quest_reward",
          "quest",
          questId,
          `Récompense de la quête : ${quest.name}`
        );
      }

      let achievement = null;

      if (quest.rewardAchievementId) {
        achievement = await this.achievementsService.unlockAchievement(
          userId,
          quest.rewardAchievementId,
          "quest"
        );
      }

      const completed = await this.questsRepository.completeQuest(
        userId,
        questId
      );

      if (!completed) {
        throw new Error("Impossible de finaliser la quête.");
      }

      const { notificationsService } = await import(
        "../notifications/notifications.service"
      );

      await notificationsService.create({
        recipientId: userId,
        type: "QUEST_COMPLETED",
        title: "Quête terminée",
        message: `La quête « ${quest.name} » est terminée. Vos récompenses ont été attribuées.`,
        data: {
          questId,
          rewardXp: quest.rewardXp,
          rewardCurrencyId: quest.rewardCurrencyId ?? null,
          rewardAmount: quest.rewardAmount,
          rewardAchievementId: quest.rewardAchievementId ?? null,
        },
      });

      return {
        questId,
        status: "completed",
        completedAt: completed.completedAt,
        reward: {
          xp: quest.rewardXp,
          currencyId: quest.rewardCurrencyId ?? null,
          amount: quest.rewardAmount,
        },
        level,
        balances,
        achievement,
      };
    } catch (error) {
      await this.questsRepository.unlockQuestCompletion(
        userId,
        questId
      );

      throw error;
    }
  }

  // =========================================================
  // SOUMISSION DE PREUVE
  // =========================================================

  async submitObjective(
    userId: string,
    questId: string,
    objectiveId: string,
    message: string,
    attachments: {
      type: "image" | "video" | "audio";
      url: string;
      originalName: string;
      mimeType: string;
      size: number;
    }[]
  ) {
    if (!message?.trim()) {
      throw new Error("Une explication est obligatoire.");
    }

    const quest = await this.getQuest(questId);

    const objective = quest.objectives.find(
      (item) => item.objectiveId === objectiveId
    );

    if (!objective) {
      throw new Error("Objectif introuvable.");
    }

    // Une validation manuelle peut être demandée pour tout objectif d'une
    // quête active. requiresProof reste utile pour empêcher la progression
    // automatique et pour le contrôle de finalisation, mais ne conditionne
    // plus l'affichage ou l'envoi d'une preuve.

    const userQuest = await this.questsRepository.findUserQuest(
      userId,
      questId
    );

    if (!userQuest || userQuest.status !== "active") {
      throw new Error("Cette quête n'est pas active.");
    }

    const userObjective = userQuest.objectives.find(
      (item) => item.objectiveId === objectiveId
    );

    if (!userObjective) {
      throw new Error(
        "Progression de l'objectif introuvable."
      );
    }

    if (!this.isObjectiveUnlocked(quest, userQuest, objectiveId)) {
      throw new Error(
        "Cet objectif est verrouillé. Terminez d'abord l'étape précédente."
      );
    }

    // Une preuve est précisément utilisée lorsque le système ne peut pas
    // constater automatiquement que l'objectif a été réalisé. Il est donc
    // normal que current soit encore à 0 au moment de la demande.
    if (userObjective.validationStatus === "pending") {
      throw new Error(
        "Une demande de validation est déjà en attente."
      );
    }

    if (userObjective.validationStatus === "approved") {
      throw new Error(
        "Cet objectif est déjà validé."
      );
    }

    const submission = await this.questsRepository.createSubmission({
      userId,
      questId,
      objectiveId,
      message: message.trim(),
      attachments,
      status: "pending",
    });

    await this.questsRepository.updateObjectiveValidation(
      userId,
      questId,
      objectiveId,
      {
        validationStatus: "pending",
        lastSubmissionId: String(submission._id),
        validationMessage: undefined,
        validatedAt: undefined,
      }
    );

    const { notificationsService } = await import(
      "../notifications/notifications.service"
    );

    await notificationsService.createForRoles(
      ["ADMIN", "OWNER"],
      {
        type: "QUEST_SUBMISSION_CREATED",
        title: "Nouvelle preuve de quête",
        message: `Une nouvelle preuve a été soumise pour « ${objective.name} ».`,
        data: {
          submissionId: String(submission._id),
          userId,
          questId,
          objectiveId,
        },
      }
    );

    return submission;
  }

  async getPendingSubmissions() {
    return this.questsRepository.findPendingSubmissions();
  }

  async getUserSubmissions(
    userId: string,
    questId?: string
  ) {
    return this.questsRepository.findUserSubmissions(
      userId,
      questId
    );
  }

  // =========================================================
  // VALIDATION ADMINISTRATIVE
  // =========================================================

  async reviewSubmission(
    submissionId: string,
    reviewerId: string,
    status: "approved" | "rejected",
    response?: string
  ) {
    const trimmedResponse = response?.trim();

    if (
      status === "rejected" &&
      !trimmedResponse
    ) {
      throw new Error(
        "Un motif est obligatoire pour refuser une preuve."
      );
    }

    const submission =
      await this.questsRepository.findSubmission(
        submissionId
      );

    if (!submission) {
      throw new Error(
        "Demande de validation introuvable."
      );
    }

    if (submission.status !== "pending") {
      throw new Error(
        "Cette demande a déjà été traitée."
      );
    }

    const reviewed =
      await this.questsRepository.reviewSubmission(
        submissionId,
        {
          status,
          adminResponse: trimmedResponse,
          reviewedBy: reviewerId,
        }
      );

    if (!reviewed) {
      throw new Error(
        "Cette demande a déjà été traitée."
      );
    }

    await this.questsRepository.updateObjectiveValidation(
      submission.userId,
      submission.questId,
      submission.objectiveId,
      {
        validationStatus: status,
        lastSubmissionId: submissionId,
        validationMessage: trimmedResponse,
        validatedAt: new Date(),
      }
    );

    // La validation administrative transforme la preuve en progression.
    // Tant que la preuve n'est pas approuvée, l'objectif reste à 0/x.
    if (status === "approved") {
      const approvedQuest = await this.questsRepository.findUserQuest(
        submission.userId,
        submission.questId
      );

      if (!approvedQuest) {
        throw new Error(
          "La quête du membre est introuvable après validation de la preuve."
        );
      }

      const approvedObjective = approvedQuest.objectives.find(
        (item) => item.objectiveId === submission.objectiveId
      );

      const questForTarget = await this.getQuest(submission.questId, true);
      const objectiveForTarget = questForTarget.objectives.find(
        (item) => item.objectiveId === submission.objectiveId
      );

      if (!approvedObjective || !objectiveForTarget) {
        throw new Error(
          "Objectif introuvable après validation de la preuve."
        );
      }

      approvedObjective.current = objectiveForTarget.target;
      await approvedQuest.save();
    }

    const quest =
      await this.getQuest(submission.questId, true);

    const objective =
      quest.objectives.find(
        (item) =>
          item.objectiveId ===
          submission.objectiveId
      );

    const { notificationsService } =
      await import(
        "../notifications/notifications.service"
      );

    await notificationsService.create({
      recipientId: submission.userId,
      type:
        status === "approved"
          ? "QUEST_SUBMISSION_APPROVED"
          : "QUEST_SUBMISSION_REJECTED",
      title:
        status === "approved"
          ? "Objectif validé"
          : "Preuve refusée",
      message:
        status === "approved"
          ? `Votre preuve pour « ${
              objective?.name ??
              submission.objectiveId
            } » a été validée.`
          : `Votre preuve pour « ${
              objective?.name ??
              submission.objectiveId
            } » a été refusée.${
              trimmedResponse
                ? ` Motif : ${trimmedResponse}`
                : ""
            }`,
      data: {
        submissionId,
        questId: submission.questId,
        objectiveId: submission.objectiveId,
        adminResponse: trimmedResponse,
      },
    });

    return reviewed;
  }
}
