import { createHash } from "node:crypto";
import { getSalesSectorSettings } from "./sales-sector-settings";
import { synthesizeSaudiVoiceReply } from "./voice-tts";
import { getOrCreatePrivateReplyAudio } from "../storage";
import { currentInboundExecution } from "../messaging/inbound-context";

export async function salesReplyAudio(
  merchant: number,
  conversation: number,
  incoming: number | undefined,
  text: string
) {
  if (
    !process.env.SARI_GEMINI_TTS_MODEL ||
    !incoming ||
    !text.trim() ||
    text.length > 1500 ||
    /https?:\/\/|\b[A-Z]{2}\d{2}[\dA-Z ]{10,}\b|آيبان|ايبان/i.test(text)
  )
    return null;
  try {
    const { voiceDialect } = await getSalesSectorSettings(merchant);
    if (!voiceDialect) return null;
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          merchant,
          conversation,
          incoming,
          voiceDialect,
          text,
          process.env.SARI_GEMINI_TTS_MODEL,
        ])
      )
      .digest("hex");
    await currentInboundExecution()?.assertOwned();
    const url = await getOrCreatePrivateReplyAudio(
      `audio/sales-reply/${merchant}/${digest}.ogg`,
      async () => {
        const voice = await synthesizeSaudiVoiceReply(text, {
          merchantId: merchant,
          dialect: voiceDialect,
          provider: "gemini",
        });
        await currentInboundExecution()?.assertOwned();
        return voice?.buffer ?? null;
      }
    );
    return url
      ? { type: "audio" as const, url, fileName: "voice-reply.ogg" }
      : null;
  } catch {
    return null;
  }
}
