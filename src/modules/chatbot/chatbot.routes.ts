import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { chatbotRateLimiter } from "../../middlewares/rateLimiter.js";

const router = Router();

const MEDICAL_DISCLAIMER =
  "Disclaimer: This information is for general educational purposes only and is not personal medical advice. Please consult a qualified healthcare professional or official blood bank for personal eligibility decisions.";

const chatSchema = z
  .object({
    message: z.string().trim().min(2, "Please enter a question").max(500, "Message is too long"),
  })
  .strict();

interface CuratedEntry {
  keywords: string[];
  topic: string;
  answer: string;
  source: string;
}

const CURATED_KB: CuratedEntry[] = [
  {
    keywords: ["eligib", "who can", "age", "weight", "qualify", "criteria", "donate"],
    topic: "Donor Eligibility",
    answer:
      "In general, healthy adults aged 18–60 (or up to 65 depending on local blood service rules) weighing at least 50 kg may be eligible to donate whole blood every 3–4 months. You should feel well on the day of donation and meet hemoglobin and blood pressure checks performed at the blood bank.",
    source: "WHO Blood Safety Guidelines",
  },
  {
    keywords: ["prepar", "before", "eat", "drink", "sleep", "fast"],
    topic: "Preparation Before Donation",
    answer:
      "Before donating blood: get a full night's sleep, eat a balanced iron-rich meal 2–3 hours prior (avoiding very fatty foods), drink plenty of water (around 500 ml extra), wear a shirt with sleeves that roll up easily, and bring a valid ID.",
    source: "Red Cross / WHO Donor Preparation Guide",
  },
  {
    keywords: ["process", "during", "long", "hurt", "pain", "happen", "step"],
    topic: "During the Donation Process",
    answer:
      "A typical whole-blood donation takes about 30–45 minutes total: registration, a brief health and hemoglobin screening, the blood draw itself (usually 8–10 minutes using a sterile single-use needle), and 10–15 minutes of rest with refreshments afterward.",
    source: "WHO Blood Donation Process Overview",
  },
  {
    keywords: ["after", "care", "recover", "rest", "exercise", "dizzy", "bandage"],
    topic: "Aftercare",
    answer:
      "After donating: rest for 10–15 minutes and have a snack and fluids, keep the bandage on for several hours, drink extra water over the next 24 hours, and avoid heavy lifting or strenuous exercise for the rest of the day. If you feel dizzy, sit or lie down with your feet elevated and notify staff.",
    source: "Standard Blood Bank Aftercare Guidance",
  },
  {
    keywords: ["myth", "safe", "weak", "infect", "needle", "hiv", "tattoo"],
    topic: "Safety & Common Myths",
    answer:
      "Blood donation uses brand-new, sterile, single-use needles and bags for every donor, so you cannot contract an infection by donating. Your body replaces the donated plasma volume within 24–48 hours and red blood cells within several weeks.",
    source: "WHO Safe Blood Donation FAQ",
  },
];

function matchCuratedFallback(message: string): { reply: string; topic: string; source: string } {
  const lower = message.toLowerCase();
  for (const entry of CURATED_KB) {
    if (
      entry.keywords.some((kw) =>
        kw === "age" ? /\bage\b/.test(lower) : lower.includes(kw)
      )
    ) {
      return { reply: entry.answer, topic: entry.topic, source: entry.source };
    }
  }
  return {
    reply:
      "I can help with general blood donation topics including donor eligibility, how to prepare before donating, what happens during the donation process, aftercare tips, and common safety myths. Try asking: 'How should I prepare before donating blood?'",
    topic: "General Blood Donation Guide",
    source: "HEMORELAY Curated Knowledge Base",
  };
}

async function callLiveAiProvider(message: string): Promise<string | null> {
  const systemPrompt =
    "You are a helpful blood donation information assistant for HEMORELAY in Bangladesh. Answer concisely in 2-4 sentences covering only general educational information (eligibility, preparation, donation process, aftercare, myths). Never diagnose, prescribe, or guarantee personal eligibility.";

  if (env.AI_PROVIDER === "gemini" && env.GEMINI_API_KEY) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(
        env.GEMINI_API_KEY
      )}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `${systemPrompt}\n\nUser question: ${message}` }] }],
          generationConfig: { maxOutputTokens: 250, temperature: 0.3 },
        }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null;
  }

  if (env.AI_PROVIDER === "openai" && env.OPENAI_API_KEY) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        max_tokens: 250,
        temperature: 0.3,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: message },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return json.choices?.[0]?.message?.content?.trim() ?? null;
  }

  return null;
}

// POST /api/chatbot/messages
router.post("/messages", chatbotRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { message } = chatSchema.parse(req.body);
    let reply: string | null = null;
    let mode: "live_ai" | "curated_fallback" = "curated_fallback";
    let source = "HEMORELAY Curated Knowledge Base";

    if (env.AI_PROVIDER !== "none") {
      try {
        reply = await callLiveAiProvider(message);
        if (reply) {
          mode = "live_ai";
          source = `Live AI (${env.AI_PROVIDER})`;
        }
      } catch {
        reply = null;
      }
    }

    if (!reply) {
      const fallback = matchCuratedFallback(message);
      reply = fallback.reply;
      source = fallback.source;
      mode = "curated_fallback";
    }

    res.json({
      success: true,
      data: {
        reply,
        disclaimer: MEDICAL_DISCLAIMER,
        mode,
        source,
      },
    });
  } catch (err) {
    next(err);
  }
});

export const chatbotRouter = router;
