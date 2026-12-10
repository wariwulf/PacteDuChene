import mongoose from "mongoose";

export async function connectDatabase() {
  try {
    await mongoose.connect(process.env.MONGO_URI as string, {
      retryWrites: false,
    });

    console.log("🍃 MongoDB connectée avec succès.");
    const retryWrites = mongoose.connection.getClient().options.retryWrites;
    console.info(`[MongoDB] retryWrites=${String(retryWrites)}`);
  } catch (error) {
    console.error("❌ Erreur de connexion MongoDB :", error);
    process.exit(1);
  }
}
