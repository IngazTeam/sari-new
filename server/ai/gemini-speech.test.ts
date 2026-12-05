import { afterEach, beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  route: vi.fn(),
  execute: vi.fn(),
  token: vi.fn(),
  budget: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("./zahypi-client", () => ({
  resolveZahyPiRuntimeConfig: m.route,
  getOptionalZahyPiRequestContext: () => undefined,
}));
vi.mock("../db/connection", () => ({
  getPool: async () => ({ execute: m.execute }),
}));
vi.mock("google-auth-library", () => ({
  GoogleAuth: class {
    getAccessToken = m.token;
  },
}));
vi.mock("./budget-ledger", () => ({ withAiBudget: m.budget }));
import { synthesizeSaudiVoiceReply } from "./voice-tts";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", m.fetch);
  vi.stubEnv("SARI_GEMINI_TTS_MODEL", "gemini-2.5-flash-tts");
  vi.stubEnv("SARI_GEMINI_TTS_PROJECT", "sari-fixture");
  m.route.mockResolvedValue({ enabled: true, provider: "openai" });
  m.execute.mockResolvedValue([[{ ok: 1 }]]);
  m.token.mockResolvedValue("synthetic");
  m.budget.mockImplementation(async (_input, op) => op({}));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("requests approved text in the selected accent and reads the OGG/Opus container", async () => {
  const audio = Buffer.from("OggS fixture OpusHead");
  m.fetch.mockResolvedValue(
    Response.json({ audioContent: audio.toString("base64") })
  );
  expect(
    (
      await synthesizeSaudiVoiceReply("متى يناسبك؟", {
        merchantId: 7,
        provider: "gemini",
        dialect: "egypt",
      })
    )?.buffer
  ).toEqual(audio);
  const [url, req] = m.fetch.mock.calls[0];
  expect(url).toBe("https://texttospeech.googleapis.com/v1/text:synthesize");
  expect(JSON.parse(req.body)).toMatchObject({
    input: { text: "متى يناسبك؟", prompt: expect.stringContaining("Egyptian") },
    voice: { languageCode: "ar-EG" },
    audioConfig: { audioEncoding: "OGG_OPUS" },
  });
  expect(m.budget).toHaveBeenCalledWith(
    expect.objectContaining({
      merchantId: 7,
      provider: "gemini",
      taskType: "voice.tts",
    }),
    expect.any(Function),
    expect.any(Function)
  );
});
it("keeps the text fallback for unpriced calls, disabled routing and invalid audio", async () => {
  const opts = { merchantId: 7, provider: "gemini" as const, dialect: "ksa" };
  m.execute.mockResolvedValueOnce([[]]);
  expect(await synthesizeSaudiVoiceReply("نعم", opts)).toBeNull();
  m.route.mockResolvedValueOnce({ enabled: false, provider: "openai" });
  expect(await synthesizeSaudiVoiceReply("نعم", opts)).toBeNull();
  expect(m.fetch).not.toHaveBeenCalled();
  m.fetch.mockResolvedValue(
    Response.json({ audioContent: Buffer.from("invalid").toString("base64") })
  );
  expect(await synthesizeSaudiVoiceReply("نعم", opts)).toBeNull();
});
