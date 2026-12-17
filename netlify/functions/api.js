import { getStore } from "@netlify/blobs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function readDefaultJson(relPath, fallback) {
  try {
    const filePath = path.join(process.cwd(), relPath);
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function getExamData(store) {
  let settings = await store.get("settings", { type: "json" });
  let true_false = await store.get("true_false", { type: "json" });
  let single = await store.get("single", { type: "json" });
  let multiple = await store.get("multiple", { type: "json" });

  if (!settings) {
    settings = readDefaultJson("data/settings.json", {
      title: "HCCDA Tech Essentials - Theory Exam",
      durationMinutes: 180,
      maxWarnings: 3,
      counts: { single: 20, multiple: 20, true_false: 10 }
    });
  }
  if (!true_false) true_false = readDefaultJson("dataset/true_false.json", []);
  if (!single) single = readDefaultJson("dataset/single.json", []);
  if (!multiple) multiple = readDefaultJson("dataset/multiple.json", []);

  return { settings, true_false, single, multiple };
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
  const elapsed = (Date.now() - session.startedAt) / 1000;
  const secondsLeft = Math.max(0, Math.round(session.durationMinutes * 60 - elapsed));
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

    const store = getStore("exam-portal-store");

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
      const trimmed = (name || "").trim();
      if (!trimmed) return jsonResp({ error: "Please enter your name." }, 400);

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

    if (req.method === "POST" && route === "/session") {
      const { id } = await req.json();
      const session = await store.get(`session_${id}`, { type: "json" });
      if (!session) return jsonResp({ error: "Session not found" }, 404);
      return jsonResp(publicSessionView(session));
    }

    if (req.method === "POST" && route === "/answer") {
      const { id, index, choice } = await req.json();
      const session = await store.get(`session_${id}`, { type: "json" });
      if (!session) return jsonResp({ error: "Session not found" }, 404);
      if (session.result) return jsonResp({ result: session.result });

      session.answers[index] = Array.isArray(choice) ? choice : [];
      await store.setJSON(`session_${id}`, session);
      return jsonResp({ ok: true });
    }

    if (req.method === "POST" && route === "/warning") {
      const { id } = await req.json();
      const session = await store.get(`session_${id}`, { type: "json" });
      if (!session) return jsonResp({ error: "Session not found" }, 404);
      if (session.result) return jsonResp({ result: session.result });

      session.warnings = (session.warnings || 0) + 1;
      if (session.warnings >= session.maxWarnings) {
        session.reason = "Auto submit: tab switching";
        session.result = scoreSession(session);
      }
      await store.setJSON(`session_${id}`, session);
      return jsonResp({ warnings: session.warnings, result: session.result });
    }

    if (req.method === "POST" && route === "/submit") {
      const { id } = await req.json();
      const session = await store.get(`session_${id}`, { type: "json" });
      if (!session) return jsonResp({ error: "Session not found" }, 404);
      if (!session.result) {
        const elapsed = (Date.now() - session.startedAt) / 1000;
        session.reason = elapsed >= session.durationMinutes * 60 ? "Time over" : "Submitted";
        session.result = scoreSession(session);
        await store.setJSON(`session_${id}`, session);
      }
      return jsonResp({ result: session.result });
    }

    // --- Admin Endpoints ---
    if (req.method === "GET" && route === "/exam") {
      const auth = req.headers.get("x-admin-password");
      if (auth !== ADMIN_PASSWORD) {
        return jsonResp({ error: "Unauthorized" }, 401);
      }
      const data = await getExamData(store);
      return jsonResp(data);
    }

    if (req.method === "POST" && route === "/save") {
      const auth = req.headers.get("x-admin-password");
      if (auth !== ADMIN_PASSWORD) {
        return jsonResp({ error: "Unauthorized" }, 401);
      }
      const { settings, true_false, single, multiple } = await req.json();
      await store.setJSON("settings", settings);
      await store.setJSON("true_false", true_false);
      await store.setJSON("single", single);
      await store.setJSON("multiple", multiple);
      return jsonResp({ ok: true });
    }

    return jsonResp({ error: "Not Found" }, 404);
  } catch (err) {
    return jsonResp({ error: err.message || "Server Error" }, 500);
  }
};
