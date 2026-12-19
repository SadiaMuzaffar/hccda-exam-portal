import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import defaultSettings from "../../data/settings.json" with { type: "json" };
import defaultTrueFalse from "../../dataset/true_false.json" with { type: "json" };
import defaultSingle from "../../dataset/single.json" with { type: "json" };
import defaultMultiple from "../../dataset/multiple.json" with { type: "json" };

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

async function getExamData(store) {
  const savedExam = await store.get("exam", { type: "json" });
  if (savedExam) return savedExam;
  const defaults = { settings: defaultSettings, true_false: defaultTrueFalse, single: defaultSingle, multiple: defaultMultiple };
  return Object.fromEntries(await Promise.all(Object.entries(defaults).map(async ([key, fallback]) => [
    key, (await store.get(key, { type: "json" })) ?? fallback
  ])));
}

function validChoice(choice, question) {
  return Array.isArray(choice) && (question.type === "multiple" || choice.length <= 1) &&
    new Set(choice).size === choice.length &&
    choice.every(option => Number.isInteger(option) && option >= 0 && option < question.options.length);
}

function validateExam(exam) {
  const settings = exam?.settings;
  if (typeof settings?.title !== "string" || !settings.title.trim() ||
      !Number.isSafeInteger(settings.durationMinutes) || settings.durationMinutes < 1 ||
      !Number.isSafeInteger(settings.maxWarnings) || settings.maxWarnings < 1) {
    return "Enter a title, a positive number of minutes, and a positive warning limit.";
  }

  let count = 0;
  for (const [type, defaultCount] of Object.entries(defaultSettings.counts)) {
    const questions = exam[type];
    const limit = settings.counts?.[type] ?? defaultCount;
    if (!Array.isArray(questions) || !Number.isSafeInteger(limit) || limit < 0) return "Invalid question bank or question count.";
    count += Math.min(limit, questions.length);
    for (const [index, question] of questions.entries()) {
      const label = `${type.replace("_", " ")} question ${index + 1}`;
      if (typeof question?.question !== "string" || !question.question.trim()) return `Enter the text for ${label}.`;
      if (type === "true_false") {
        if (![true, false, "True", "False"].includes(question.answer)) return `Select the answer for ${label}.`;
      } else {
        const { options, answer } = question;
        if (!Array.isArray(options) || options.length < 2 || options.some(option => typeof option !== "string" || !option.trim())) {
          return `Enter the options for ${label}.`;
        }
        const choice = Array.isArray(answer) ? answer : [answer];
        if (!choice.length || !validChoice(choice, { type, options })) return `Select a valid answer for ${label}.`;
      }
    }
  }
  return count ? null : "Add at least one question that can appear in the exam.";
}

function timeRemaining(session) {
  return session.startedAt + session.durationMinutes * 60_000 - Date.now();
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function scoreSession(session) {
  const sections = {};
  let totalScore = 0;
  let totalQuestions = session.questions.length;

  session.questions.forEach((q, idx) => {
    if (!sections[q.type]) sections[q.type] = { score: 0, total: 0 };
    sections[q.type].total++;

    const given = [...(session.answers[idx] || [])].sort((a, b) => a - b);
    const correct = [...(q.correctAnswer || [])].sort((a, b) => a - b);
    const isCorrect =
      given.length === correct.length &&
      given.every((v, i) => v === correct[i]);

    if (isCorrect) {
      sections[q.type].score++;
      totalScore++;
    }
  });

  return {
    name: session.name,
    score: totalScore,
    total: totalQuestions,
    sections,
    reason: session.reason || "Submitted",
    submittedAt: new Date().toISOString()
  };
}

function publicSessionView(session) {
  const secondsLeft = Math.max(0, Math.ceil(timeRemaining(session) / 1000));
  return {
    id: session.id,
    name: session.name,
    secondsLeft,
    warnings: session.warnings,
    maxWarnings: session.maxWarnings,
    questions: session.questions.map(q => ({
      type: q.type,
      question: q.question,
      options: q.options
    })),
    answers: session.answers,
    result: session.result || null
  };
}

export default async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/(\.netlify\/functions\/api|api)/, "");

  try {
    if (["/login", "/exam", "/save"].includes(route) && !ADMIN_PASSWORD) {
      return jsonResp({ error: "Admin login is not configured" }, 503);
    }

    if (req.method === "POST" && route === "/login") {
      const { password } = await req.json();
      if (password === ADMIN_PASSWORD) {
        return jsonResp({ ok: true });
      }
      return jsonResp({ error: "Wrong password" }, 401);
    }

    if (["/exam", "/save"].includes(route) && req.headers.get("x-admin-password") !== ADMIN_PASSWORD) {
      return jsonResp({ error: "Unauthorized" }, 401);
    }

    const store = getStore({ name: "exam-portal-store", consistency: "strong" });

    // --- Student Endpoints ---
    if (req.method === "GET" && route === "/info") {
      const { settings, true_false, single, multiple } = await getExamData(store);
      const c = settings.counts || { single: 20, multiple: 20, true_false: 10 };
      const count =
        Math.min(c.true_false ?? 10, true_false.length) +
        Math.min(c.single ?? 20, single.length) +
        Math.min(c.multiple ?? 20, multiple.length);
      return jsonResp({
        title: settings.title || "HCCDA Tech Essentials - Theory Exam",
        minutes: settings.durationMinutes || 180,
        maxWarnings: settings.maxWarnings || 3,
        count
      });
    }

    if (req.method === "POST" && route === "/start") {
      const { name } = await req.json();
      const trimmed = typeof name === "string" ? name.trim() : "";
      if (!trimmed || trimmed.length > 60) return jsonResp({ error: "Enter a name of 1 to 60 characters." }, 400);

      const { settings, true_false, single, multiple } = await getExamData(store);
      const c = settings.counts || { single: 20, multiple: 20, true_false: 10 };

      const pickedTF = shuffle(true_false)
        .slice(0, Math.min(c.true_false ?? 10, true_false.length))
        .map(q => ({
          type: "true_false",
          question: q.question,
          options: ["True", "False"],
          correctAnswer: q.answer === true || q.answer === "True" ? [0] : [1]
        }));

      const pickedSingle = shuffle(single)
        .slice(0, Math.min(c.single ?? 20, single.length))
        .map(q => ({
          type: "single",
          question: q.question,
          options: q.options || [],
          correctAnswer: Array.isArray(q.answer) ? q.answer : [Number(q.answer)]
        }));

      const pickedMulti = shuffle(multiple)
        .slice(0, Math.min(c.multiple ?? 20, multiple.length))
        .map(q => ({
          type: "multiple",
          question: q.question,
          options: q.options || [],
          correctAnswer: Array.isArray(q.answer) ? q.answer : [Number(q.answer)]
        }));

      const questions = [...pickedTF, ...pickedSingle, ...pickedMulti];
      if (!questions.length) return jsonResp({ error: "This exam has no questions yet." }, 409);
      const id = crypto.randomUUID();
      const session = {
        id,
        name: trimmed,
        startedAt: Date.now(),
        durationMinutes: settings.durationMinutes || 180,
        maxWarnings: settings.maxWarnings || 3,
        warnings: 0,
        questions,
        answers: {},
        result: null
      };

      await store.setJSON(`session_${id}`, session);
      return jsonResp(publicSessionView(session));
    }

    if (req.method === "POST" && ["/session", "/answer", "/warning", "/submit"].includes(route)) {
      const { id, index, choice } = await req.json();
      if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) {
        return jsonResp({ error: "Session not found" }, 404);
      }
      const session = await store.get(`session_${id}`, { type: "json" });
      if (!session) return jsonResp({ error: "Session not found" }, 404);
      if (!session.result && timeRemaining(session) <= 0) {
        session.reason = "Time over";
        session.result = scoreSession(session);
        await store.setJSON(`session_${id}`, session);
      }
      if (route === "/session") return jsonResp(publicSessionView(session));
      if (session.result) return jsonResp({ result: session.result });
      if (route === "/answer") {
        const question = Number.isInteger(index) && session.questions[index];
        if (!question || !validChoice(choice, question)) return jsonResp({ error: "Invalid answer" }, 400);
        session.answers[index] = choice;
      } else if (route === "/warning") {
        session.warnings++;
        if (session.warnings >= session.maxWarnings) {
          session.reason = "Auto submit: tab switching";
          session.result = scoreSession(session);
        }
      } else {
        session.reason = "Submitted";
        session.result = scoreSession(session);
      }
      await store.setJSON(`session_${id}`, session);
      return jsonResp({ ok: true, warnings: session.warnings, result: session.result });
    }

    // --- Admin Endpoints ---
    if (req.method === "GET" && route === "/exam") {
      const data = await getExamData(store);
      return jsonResp(data);
    }

    if (req.method === "POST" && route === "/save") {
      const exam = await req.json();
      const error = validateExam(exam);
      if (error) return jsonResp({ error }, 400);
      const { settings, true_false, single, multiple } = exam;
      await store.setJSON("exam", { settings, true_false, single, multiple });
      return jsonResp({ ok: true });
    }

    return jsonResp({ error: "Not Found" }, 404);
  } catch (err) {
    if (err instanceof SyntaxError) return jsonResp({ error: "Invalid request data" }, 400);
    console.error("Exam API request failed", route, err.name);
    return jsonResp({ error: "The exam service is temporarily unavailable. Please try again." }, 500);
  }
};
