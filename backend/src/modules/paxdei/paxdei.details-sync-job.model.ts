import mongoose, { Schema } from "mongoose";

export type PaxDeiDetailsJobStatus = "IDLE" | "RUNNING" | "PAUSED" | "COMPLETED";

export interface PaxDeiDetailsSyncJobData {
  _id: string;
  status: PaxDeiDetailsJobStatus;
  pendingItemIds: string[];
  failedItemIds: string[];
  total: number;
  processed: number;
  succeeded: number;
  partial: number;
  failed: number;
  delayMs: number;
  stopRequested: boolean;
  currentItemId?: string;
  lastError?: string;
  resumeAfter?: Date;
  updatedAt: Date;
  startedAt?: Date;
}

const PaxDeiDetailsSyncJobSchema = new Schema<PaxDeiDetailsSyncJobData>(
  {
    _id: { type: String, default: "global" },
    status: { type: String, enum: ["IDLE", "RUNNING", "PAUSED", "COMPLETED"], default: "IDLE" },
    pendingItemIds: { type: [String], default: [] },
    failedItemIds: { type: [String], default: [] },
    total: { type: Number, default: 0 },
    processed: { type: Number, default: 0 },
    succeeded: { type: Number, default: 0 },
    partial: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    delayMs: { type: Number, default: 1500 },
    stopRequested: { type: Boolean, default: false },
    currentItemId: { type: String },
    lastError: { type: String },
    resumeAfter: { type: Date },
    startedAt: { type: Date },
  },
  { timestamps: { createdAt: false, updatedAt: true }, versionKey: false },
);

export const PaxDeiDetailsSyncJob = mongoose.models.PaxDeiDetailsSyncJob ||
  mongoose.model<PaxDeiDetailsSyncJobData>("PaxDeiDetailsSyncJob", PaxDeiDetailsSyncJobSchema);
