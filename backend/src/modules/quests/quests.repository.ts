import {
  Quest,
  UserQuest,
} from "./quests.model";
import type {
  QuestCategory,
  QuestObjective,
  QuestStep,
} from "./quests.types";
import { User } from "../users/user.model";
import { QuestSubmission } from "./quest-submission.model";
import { QuestDeletionJob } from "./quest-deletion.model";
import { QuestSuspensionJob } from "./quest-suspension.model";
import { Notification } from "../notifications/notifications.model";
import type { ClientSession } from "mongoose";

type QuestWriteData = {
  questId: string;
  name: string;
  category: QuestCategory;
  description?: string;
  imageUrl?: string;
  difficulty?: number;
  prerequisites?: string[];
  steps?: QuestStep[];
  objectives: QuestObjective[];
  rewardXp: number;
  rewardCurrencyId?: string;
  rewardAmount: number;
  rewardAchievementId?: string;
  enabled?: boolean;
};

type QuestUpdateData = Partial<Omit<QuestWriteData, "questId" | "objectives">> & {
  objectives?: QuestObjective[];
};

export class QuestsRepository {
  async findAll() {
    return Quest.find({
      deletedAt: null,
      suspendedAt: null,
      deletionPending: { $ne: true },
      suspensionPending: { $ne: true },
    }).sort({ name: 1 });
  }

  async findDeleted() {
    return Quest.find({
      deletedAt: { $ne: null },
      deletionPending: { $ne: true },
      suspensionPending: { $ne: true },
    }).sort({ deletedAt: -1, name: 1 });
  }

  async findSuspended() {
    return Quest.find({
      deletedAt: null,
      suspendedAt: { $ne: null },
      deletionPending: { $ne: true },
      suspensionPending: { $ne: true },
    }).sort({ suspendedAt: -1, name: 1 });
  }

  async findByQuestId(
    questId: string,
    includeDeleted = false
  ) {
    return Quest.findOne({
      questId,
      ...(includeDeleted ? {} : { deletedAt: null }),
      suspendedAt: null,
      deletionPending: { $ne: true },
      suspensionPending: { $ne: true },
    });
  }

  async create(data: QuestWriteData) {
    return Quest.create(data);
  }

  async update(
    questId: string,
    data: QuestUpdateData
  ) {
    return Quest.findOneAndUpdate(
      { questId, deletionPending: { $ne: true }, suspensionPending: { $ne: true }, suspendedAt: null },
      data,
      {
        returnDocument: "after",
        runValidators: true,
      }
    );
  }

  async softDelete(questId: string) {
    return Quest.findOneAndUpdate(
      {
        questId,
        deletedAt: null,
        suspendedAt: null,
        deletionPending: { $ne: true },
        suspensionPending: { $ne: true },
      },
      {
        $set: {
          deletedAt: new Date(),
        },
      },
      {
        returnDocument: "after",
      }
    );
  }

  async restore(questId: string) {
    return Quest.findOneAndUpdate(
      {
        questId,
        deletedAt: { $ne: null },
        deletionPending: { $ne: true },
        suspensionPending: { $ne: true },
      },
      {
        $set: {
          deletedAt: null,
        },
      },
      {
        returnDocument: "after",
      }
    );
  }

  async findPermanentDeletionJob(questId: string) {
    return QuestDeletionJob.findOne({ questId });
  }

  async findSuspensionJob(questId: string) {
    return QuestSuspensionJob.findOne({ questId });
  }

  async findPendingPermanentDeletions() {
    const [deletions, suspensions] = await Promise.all([
      QuestDeletionJob.find({ status: "prepared" })
        .select({ questId: 1, questName: 1, updatedAt: 1 }).lean(),
      QuestSuspensionJob.find({ status: "prepared" })
        .select({ questId: 1, questName: 1, updatedAt: 1 }).lean(),
    ]);
    return [
      ...deletions.map((job) => ({ ...job, operation: "delete" as const })),
      ...suspensions.map((job) => ({ ...job, operation: "suspend" as const })),
    ].sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime());
  }

  async prepareQuestSuspension(questId: string) {
    const quest = await Quest.findOne({ questId }).lean();
    if (!quest || quest.deletedAt) return null;
    if (quest.deletionPending) throw new Error("Cette quête est en cours de suppression définitive.");
    const existingJob = await QuestSuspensionJob.findOne({ questId });
    if (quest.suspendedAt && !quest.suspensionPending) return existingJob;
    if (await QuestDeletionJob.exists({ questId, status: "prepared" })) {
      throw new Error("La suppression définitive de cette quête doit d'abord être reprise.");
    }

    let job = existingJob;
    if (job?.status === "prepared") {
      const resumedLock = await Quest.updateOne(
        { questId, deletionPending: { $ne: true }, suspendedAt: null },
        { $set: { suspensionPending: true } },
      );
      if (resumedLock.matchedCount !== 1) {
        const current = await Quest.findOne({ questId }).select({ suspensionPending: 1, deletionPending: 1 });
        if (!current?.suspensionPending || current.deletionPending) {
          throw new Error("Une autre opération est en cours sur cette quête.");
        }
      }
    } else {
      const acquiredLock = await Quest.updateOne(
        {
          questId,
          deletedAt: null,
          suspendedAt: null,
          deletionPending: { $ne: true },
          suspensionPending: { $ne: true },
        },
        { $set: { suspensionPending: true } },
      );
      if (acquiredLock.matchedCount !== 1) {
        throw new Error("La quête a déjà été suspendue ou une autre opération est en cours.");
      }

      try {
        if (job) {
          job = await QuestSuspensionJob.findOneAndUpdate(
            { questId, status: "completed" },
            {
              $set: {
                questDocumentId: String(quest._id),
                questName: quest.name,
                submissionIds: [],
                fileUrls: [],
                processedFileUrls: [],
                skippedFileUrls: [],
                status: "prepared",
              },
              $unset: { completedAt: 1 },
            },
            { returnDocument: "after" },
          );
        } else {
          job = await QuestSuspensionJob.create({
            questId,
            questDocumentId: String(quest._id),
            questName: quest.name,
            submissionIds: [],
            fileUrls: [],
            processedFileUrls: [],
            skippedFileUrls: [],
            status: "prepared",
          });
        }
      } catch (error) {
        await Quest.updateOne({ questId, suspensionPending: true }, { $set: { suspensionPending: false } });
        throw error;
      }
    }

    if (!job) {
      await Quest.updateOne({ questId, suspensionPending: true }, { $set: { suspensionPending: false } });
      throw new Error("Impossible de préparer la remise à zéro de la quête.");
    }

    const submissions = await QuestSubmission.find({ questId }).select({ _id: 1, attachments: 1 }).lean();
    await QuestSuspensionJob.updateOne(
      { questId },
      {
        $addToSet: {
          submissionIds: { $each: submissions.map((submission) => String(submission._id)) },
          fileUrls: { $each: submissions.flatMap((submission) => (submission.attachments ?? []).map((attachment) => attachment.url)) },
        },
      },
    );
    return QuestSuspensionJob.findOne({ questId });
  }

  async resetSuspendedQuestData(questId: string, session?: ClientSession) {
    const submissionsQuery = QuestSubmission.find({ questId }).select({ _id: 1, attachments: 1 });
    const jobQuery = QuestSuspensionJob.findOne({ questId });
    if (session) {
      submissionsQuery.session(session);
      jobQuery.session(session);
    }
    const submissions = await submissionsQuery.lean();
    const job = await jobQuery;
    if (!job) throw new Error("Le manifeste de suspension de la quête est introuvable.");

    const submissionIds = [...new Set([
      ...job.submissionIds,
      ...submissions.map((submission) => String(submission._id)),
    ])];
    const fileUrls = [
      ...(job.fileUrls ?? []),
      ...submissions.flatMap((submission) => (submission.attachments ?? []).map((attachment) => attachment.url)),
    ].filter((url): url is string => typeof url === "string" && Boolean(url.trim()));

    const manifestUpdate = QuestSuspensionJob.updateOne(
      { questId },
      { $addToSet: {
        submissionIds: { $each: submissionIds },
        fileUrls: { $each: fileUrls },
      } },
    );
    if (session) manifestUpdate.session(session);
    await manifestUpdate;

    const notificationDelete = Notification.deleteMany({
      $or: [
        { "data.questId": questId },
        ...(submissionIds.length ? [{ "data.submissionId": { $in: submissionIds } }] : []),
      ],
    });
    const userQuestDelete = UserQuest.deleteMany({ questId });
    const submissionDelete = QuestSubmission.deleteMany({ questId });
    if (session) {
      notificationDelete.session(session);
      userQuestDelete.session(session);
      submissionDelete.session(session);
    }
    await notificationDelete;
    await userQuestDelete;
    await submissionDelete;
  }

  async markSuspensionFileProcessed(questId: string, url: string, skipped = false) {
    return QuestSuspensionJob.updateOne(
      { questId },
      { $addToSet: {
        processedFileUrls: url,
        ...(skipped ? { skippedFileUrls: url } : {}),
      } },
    );
  }

  async completeSuspension(questId: string, session?: ClientSession) {
    const questUpdate = Quest.updateOne(
      {
        questId,
        deletedAt: null,
        $or: [{ suspensionPending: true }, { suspendedAt: { $ne: null } }],
      },
      { $set: { suspendedAt: new Date(), suspensionPending: false } },
    );
    const jobUpdate = QuestSuspensionJob.updateOne(
      { questId, status: "prepared" },
      { $set: { status: "completed", completedAt: new Date() } },
    );
    if (session) {
      questUpdate.session(session);
      jobUpdate.session(session);
    }
    const questResult = await questUpdate;
    if (questResult.matchedCount !== 1) {
      throw new Error("La quête ne peut pas être finalisée comme suspendue.");
    }
    const jobResult = await jobUpdate;
    if (jobResult.matchedCount !== 1) {
      throw new Error("Le manifeste de suspension n'est plus en attente.");
    }
    return QuestSuspensionJob.findOne({ questId });
  }

  async reactivateQuest(questId: string) {
    return Quest.findOneAndUpdate(
      {
        questId,
        deletedAt: null,
        suspendedAt: { $ne: null },
        suspensionPending: { $ne: true },
        deletionPending: { $ne: true },
      },
      { $set: { suspendedAt: null } },
      { returnDocument: "after" },
    );
  }

  async preparePermanentDeletion(questId: string) {
    const quest = await Quest.findOne({ questId }).lean();
    let job = await QuestDeletionJob.findOne({ questId });

    if (quest?.suspensionPending || await QuestSuspensionJob.exists({ questId, status: "prepared" })) {
      throw new Error("La remise à zéro de suspension doit d'abord être reprise.");
    }

    if (job?.status === "completed") {
      if (!quest) return job;
      throw new Error("Une quête portant cet identifiant a déjà été supprimée définitivement.");
    }

    if (!quest && !job) return null;

    const isNewJob = !job;
    if (!job) {
      if (!quest) return null;
      job = await QuestDeletionJob.create({
        questId,
        questDocumentId: String(quest._id),
        questName: quest.name,
        status: "prepared",
        submissionIds: [],
        fileUrls: [],
        processedFileUrls: [],
        skippedFileUrls: [],
      });
    }

    const deletionLock = await Quest.updateOne(
      { questId, suspensionPending: { $ne: true } },
      { $set: { deletionPending: true, enabled: false } },
    );
    if (quest && deletionLock.matchedCount !== 1) {
      if (isNewJob) await QuestDeletionJob.deleteOne({ questId, status: "prepared" });
      throw new Error("Une autre opération est en cours sur cette quête.");
    }

    const submissions = await QuestSubmission.find({ questId })
      .select({ _id: 1, attachments: 1 })
      .lean();
    const submissionIds = submissions.map((submission) => String(submission._id));
    const fileUrls = [
      quest?.imageUrl,
      ...(quest?.steps ?? []).map((step: any) => step.imageUrl),
      ...submissions.flatMap((submission) =>
        (submission.attachments ?? []).map((attachment) => attachment.url),
      ),
    ].filter((url): url is string => typeof url === "string" && Boolean(url.trim()));

    await QuestDeletionJob.updateOne(
      { questId },
      {
        $addToSet: {
          submissionIds: { $each: submissionIds },
          fileUrls: { $each: fileUrls },
        },
      },
    );

    return QuestDeletionJob.findOne({ questId });
  }

  async deleteQuestData(questId: string, session?: ClientSession) {
    const questQuery = Quest.findOne({ questId });
    const submissionsQuery = QuestSubmission.find({ questId }).select({ _id: 1, attachments: 1 });
    const jobQuery = QuestDeletionJob.findOne({ questId });
    if (session) {
      questQuery.session(session);
      submissionsQuery.session(session);
      jobQuery.session(session);
    }

    const quest = await questQuery.lean();
    const submissions = await submissionsQuery.lean();
    const job = await jobQuery;

    if (!job) throw new Error("Le manifeste de suppression de la quête est introuvable.");

    const submissionIds = [
      ...new Set([
        ...job.submissionIds,
        ...submissions.map((submission) => String(submission._id)),
      ]),
    ];
    const fileUrls = [
      ...(job.fileUrls ?? []),
      quest?.imageUrl,
      ...(quest?.steps ?? []).map((step: any) => step.imageUrl),
      ...submissions.flatMap((submission) =>
        (submission.attachments ?? []).map((attachment) => attachment.url),
      ),
    ].filter((url): url is string => typeof url === "string" && Boolean(url.trim()));

    const manifestUpdate = QuestDeletionJob.updateOne(
      { questId },
      {
        $addToSet: {
          submissionIds: { $each: submissionIds },
          fileUrls: { $each: fileUrls },
        },
      },
    );
    if (session) manifestUpdate.session(session);
    await manifestUpdate;

    const notificationFilter = {
      $or: [
        { "data.questId": questId },
        ...(submissionIds.length > 0
          ? [{ "data.submissionId": { $in: submissionIds } }]
          : []),
      ],
    };
    const notificationDelete = Notification.deleteMany(notificationFilter);
    const userQuestDelete = UserQuest.deleteMany({ questId });
    const submissionDelete = QuestSubmission.deleteMany({ questId });
    const prerequisiteUpdate = Quest.updateMany(
      { questId: { $ne: questId }, prerequisites: questId },
      { $pull: { prerequisites: questId } },
    );
    const questDelete = Quest.deleteOne({ questId });

    if (session) {
      notificationDelete.session(session);
      userQuestDelete.session(session);
      submissionDelete.session(session);
      prerequisiteUpdate.session(session);
      questDelete.session(session);
    }

    await notificationDelete;
    await userQuestDelete;
    await submissionDelete;
    await prerequisiteUpdate;
    await questDelete;
  }

  async findFileReferences(url: string, kind: "quest-media" | "submission") {
    if (kind === "submission") {
      return QuestSubmission.exists({ "attachments.url": url });
    }

    return Quest.exists({ $or: [{ imageUrl: url }, { "steps.imageUrl": url }] });
  }

  async markDeletionFileProcessed(questId: string, url: string, skipped = false) {
    return QuestDeletionJob.updateOne(
      { questId },
      {
        $addToSet: {
          processedFileUrls: url,
          ...(skipped ? { skippedFileUrls: url } : {}),
        },
      },
    );
  }

  async completePermanentDeletion(questId: string) {
    return QuestDeletionJob.findOneAndUpdate(
      { questId },
      { $set: { status: "completed", completedAt: new Date() } },
      { returnDocument: "after" },
    );
  }

  async updateQuestImage(questId: string, imageUrl: string) {
    return Quest.findOneAndUpdate(
      { questId, deletedAt: null, suspendedAt: null, deletionPending: { $ne: true }, suspensionPending: { $ne: true } },
      { $set: { imageUrl } },
      { returnDocument: "after", runValidators: true }
    );
  }

  async updateStepImage(
    questId: string,
    stepId: string,
    imageUrl: string
  ) {
    return Quest.findOneAndUpdate(
      {
        questId,
        deletedAt: null,
        suspendedAt: null,
        deletionPending: { $ne: true },
        suspensionPending: { $ne: true },
        "steps.stepId": stepId,
      },
      { $set: { "steps.$.imageUrl": imageUrl } },
      { returnDocument: "after", runValidators: true }
    );
  }

  async findUserQuest(
    userId: string,
    questId: string
  ) {
    return UserQuest.findOne({
      userId,
      questId,
    });
  }

  async arePrerequisitesCompleted(
    userId: string,
    prerequisites: string[]
  ) {
    if (prerequisites.length === 0) {
      return true;
    }

    const completedCount =
      await UserQuest.countDocuments({
        userId,
        questId: { $in: prerequisites },
        status: "completed",
      });

    return completedCount === prerequisites.length;
  }

  async lockQuestCompletion(
    userId: string,
    questId: string
  ) {
    return UserQuest.findOneAndUpdate(
      {
        userId,
        questId,
        status: "active",
        completionProcessing: false,
      },
      {
        $set: {
          completionProcessing: true,
        },
      },
      { returnDocument: "after" }
    );
  }

  async completeQuest(
    userId: string,
    questId: string
  ) {
    return UserQuest.findOneAndUpdate(
      {
        userId,
        questId,
        status: "active",
        completionProcessing: true,
      },
      {
        $set: {
          status: "completed",
          completedAt: new Date(),
          completionProcessing: false,
        },
      },
      { returnDocument: "after" }
    );
  }

  async unlockQuestCompletion(
    userId: string,
    questId: string
  ) {
    return UserQuest.findOneAndUpdate(
      {
        userId,
        questId,
        status: "active",
        completionProcessing: true,
      },
      {
        $set: {
          completionProcessing: false,
        },
      },
      { returnDocument: "after" }
    );
  }

  async findUserQuests(
    userId: string,
    includeDeleted = false
  ) {
    const userQuests = await UserQuest.find({ userId }).sort({
      startedAt: -1,
    });

    if (includeDeleted || userQuests.length === 0) {
      return userQuests;
    }

    const questIds = [...new Set(userQuests.map((userQuest) => userQuest.questId))];

    const activeQuests = await Quest.find({
      questId: { $in: questIds },
      deletedAt: null,
      suspendedAt: null,
      deletionPending: { $ne: true },
      suspensionPending: { $ne: true },
    }).select({ questId: 1 });

    const activeQuestIds = new Set(
      activeQuests.map((quest) => quest.questId)
    );

    return userQuests.filter((userQuest) =>
      activeQuestIds.has(userQuest.questId)
    );
  }

  async hasUserQuests(questId: string) {
    const count = await UserQuest.countDocuments({
      questId,
    });

    return count > 0;
  }

  async startQuest(
    userId: string,
    questId: string,
    objectives: {
      objectiveId: string;
      current: number;
      validationStatus:
        | "not_required"
        | "not_submitted";
    }[]
  ) {
    const quest = await Quest.exists({ questId, deletedAt: null, suspendedAt: null, deletionPending: { $ne: true }, suspensionPending: { $ne: true } });
    if (!quest) throw new Error("Cette quête est en cours de suppression ou introuvable.");

    return UserQuest.create({
      userId,
      questId,
      objectives,
      status: "active",
      startedAt: new Date(),
      completionProcessing: false,
    });
  }

  async findSubmission(submissionId: string) {
    const { QuestSubmission } =
      await import("./quest-submission.model");

    return QuestSubmission.findById(submissionId);
  }

  async findPendingSubmissions() {
    const { QuestSubmission } =
      await import("./quest-submission.model");

    const submissions = await QuestSubmission.find({
      status: "pending",
    }).sort({ createdAt: -1 });

    if (submissions.length === 0) {
      return submissions;
    }

    // Les soumissions ne stockent volontairement que le userId.
    // On enrichit la réponse administrative avec les informations
    // publiques du membre afin que l'administrateur puisse identifier
    // immédiatement l'auteur de la preuve.
    const userIds = [
      ...new Set(
        submissions.map((submission) =>
          String(submission.userId)
        )
      ),
    ];

    const users = await User.find({
      _id: { $in: userIds },
      status: { $ne: "DELETED" },
    })
      .select("_id profile discord paxDei")
      .lean();

    const usersById = new Map(
      users.map((user: any) => [
        String(user._id),
        user,
      ])
    );

    return submissions.map((submission: any) => {
      const user = usersById.get(
        String(submission.userId)
      );

      return {
        ...submission.toObject(),
        member: user
          ? {
              id: String(user._id),
              username: user.profile?.username ?? "",
              displayName: user.profile?.displayName,
              avatar: user.profile?.avatar,
              discordUsername: user.discord?.username,
              characterName: user.paxDei?.characterName,
            }
          : undefined,
      };
    });
  }

  async findUserSubmissions(
    userId: string,
    questId?: string
  ) {
    const { QuestSubmission } =
      await import("./quest-submission.model");

    return QuestSubmission.find({
      userId,
      ...(questId ? { questId } : {}),
    }).sort({ createdAt: -1 });
  }

  async createSubmission(
    data: Record<string, unknown>
  ) {
    const questId = String(data.questId ?? "");
    const quest = await Quest.exists({ questId, deletedAt: null, suspendedAt: null, deletionPending: { $ne: true }, suspensionPending: { $ne: true } });
    if (!quest) throw new Error("Cette quête est en cours de suppression ou introuvable.");

    return QuestSubmission.create(data);
  }

  async reviewSubmission(
    submissionId: string,
    data: {
      status: "approved" | "rejected";
      adminResponse?: string;
      reviewedBy: string;
    }
  ) {
    const { QuestSubmission } =
      await import("./quest-submission.model");

    return QuestSubmission.findOneAndUpdate(
      {
        _id: submissionId,
        status: "pending",
      },
      {
        $set: {
          ...data,
          reviewedAt: new Date(),
        },
      },
      { returnDocument: "after" }
    );
  }

  async updateObjectiveValidation(
    userId: string,
    questId: string,
    objectiveId: string,
    data: {
      validationStatus:
        | "not_required"
        | "not_submitted"
        | "pending"
        | "approved"
        | "rejected";
      lastSubmissionId?: string;
      validationMessage?: string;
      validatedAt?: Date;
    }
  ) {
    const set: Record<string, unknown> = {
      "objectives.$.validationStatus":
        data.validationStatus,
    };

    if (
      data.lastSubmissionId !== undefined
    ) {
      set["objectives.$.lastSubmissionId"] =
        data.lastSubmissionId;
    }

    if (
      data.validationMessage !== undefined
    ) {
      set["objectives.$.validationMessage"] =
        data.validationMessage;
    } else if (
      data.validationStatus === "pending" ||
      data.validationStatus === "approved"
    ) {
      set["objectives.$.validationMessage"] =
        undefined;
    }

    if (data.validatedAt !== undefined) {
      set["objectives.$.validatedAt"] =
        data.validatedAt;
    } else if (
      data.validationStatus === "pending"
    ) {
      set["objectives.$.validatedAt"] =
        undefined;
    }

    return UserQuest.findOneAndUpdate(
      {
        userId,
        questId,
        status: "active",
        "objectives.objectiveId": objectiveId,
      },
      { $set: set },
      { returnDocument: "after" }
    );
  }
}

export const questsRepository =
  new QuestsRepository();
