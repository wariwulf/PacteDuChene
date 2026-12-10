import mongoose, { Schema } from "mongoose";

export interface QuestSuspensionJobDocument {
  questId: string;
  questDocumentId: string;
  questName: string;
  submissionIds: string[];
  fileUrls: string[];
  processedFileUrls: string[];
  skippedFileUrls: string[];
  status: "prepared" | "completed";
  completedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

const questSuspensionJobSchema = new Schema<QuestSuspensionJobDocument>(
  {
    questId: { type: String, required: true, unique: true, index: true },
    questDocumentId: { type: String, required: true },
    questName: { type: String, required: true },
    submissionIds: { type: [String], default: [] },
    fileUrls: { type: [String], default: [] },
    processedFileUrls: { type: [String], default: [] },
    skippedFileUrls: { type: [String], default: [] },
    status: { type: String, enum: ["prepared", "completed"], default: "prepared", index: true },
    completedAt: Date,
  },
  { timestamps: true },
);

export const QuestSuspensionJob =
  mongoose.models.QuestSuspensionJob ||
  mongoose.model<QuestSuspensionJobDocument>("QuestSuspensionJob", questSuspensionJobSchema);
