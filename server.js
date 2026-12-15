
const express = require("express");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFile } = require("child_process");
const ffmpegPath = require("ffmpeg-static");
const multer = require("multer");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const generatedDir = path.join(__dirname, "generated");
fs.mkdirSync(generatedDir, { recursive: true });
app.use("/videos", express.static(generatedDir));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 35 * 1024 * 1024 }
});

// -------------------- GEMINI SCRIPT GENERATION --------------------

async function makeScript(topic, language, style) {
  const key = process.env.GEMINI_API_KEY;

  if (!key) {
    throw new Error("GEMINI_API_KEY is missing in Render environment variables.");
  }

  const prompt = `Create a voiceover script for a 90-second ${style} video about: "${topic}".
Language: ${language}.
Return ONLY valid JSON, no markdown:
{"title":"short title","description":"one-sentence description","scenes":[{"narration":"spoken narration for this scene","visual_query":"short stock-footage search phrase","caption":"short on-screen caption"}]}
Create exactly 6 scenes. Total narration should be about 175-205 words, natural, engaging, accurate, and suitable for a general audience.`;

  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.7 }
    })
  });

  const responseText = await response.text();

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw new Error(
      `Gemini returned an invalid response (HTTP ${response.status}): ${responseText.slice(0, 300) || "Empty response"}`
    );
  }

  if (!response.ok) {
    throw new Error(
      data.error?.message || `Gemini request failed (HTTP ${response.status}).`
    );
  }

  const raw = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("") || "";

  if (!raw) {
    throw new Error("Gemini returned no script. Please try again.");
  }

  let parsed;
  try {
    const cleaned = raw
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();

    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error("Gemini returned an invalid script format. Please try again.");
  }

  if (!Array.isArray(parsed.scenes) || parsed.scenes.length !== 6) {
    throw new Error("The AI did not return six scenes. Please try again.");
  }

  return parsed;
}

// -------------------- PIXABAY VIDEO SEARCH --------------------

async function getClip(query) {
  const key = process.env.PIXABAY_API_KEY;

  if (!key) {
    throw new Error("PIXABAY_API_KEY is missing in Render environment variables.");
  }

  const params = new URLSearchParams({
    key,
    q: String(query || "nature").slice(0, 100),
    per_page: "10",
    safesearch: "true"
  });

  const url = `https://pixabay.com/api/videos/?${params}`;

  const response = await fetch(url, {
    headers: { Accept: "application/json" }
  });

  const responseText = await response.text();

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw new Error("Pixabay returned an invalid response.");
  }

  if (!response.ok) {
    throw new Error(data.error || `Pixabay request failed (HTTP ${response.status}).`);
  }

  const choices = (data.hits || []).flatMap(video => {
    const files = video.videos || {};

    return ["large", "medium", "small", "tiny"]
      .map(size => files[size])
      .filter(file => file && file.url)
      .map(file => ({
        url: file.url,
        width: file.width,
        height: file.height
      }));
  });

  choices.sort((a, b) =>
    (b.height >= b.width) - (a.height >= a.width) ||
    (b.width * b.height) - (a.width * a.height)
  );

  return choices[0] || null;
}

// -------------------- FFMPEG HELPERS --------------------

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath,
      args,
      { timeout: 300000, maxBuffer: 12 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message).slice(-2200)));
        } else {
          resolve();
        }
      }
    );
  });
}

function srtTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;

  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(milli).padStart(3, "0")}`;
}

function safeSrt(text) {
  return String(text || "").replace(/[{}\r]/g, "").replace(/\n/g, " ");
}

// -------------------- GENERATE SCRIPT ROUTE --------------------

app.post("/api/generate-script", async (req, res) => {
  try {
    const {
      topic,
      language = "English",
      style = "Documentary"
    } = req.body || {};

    if (!topic || topic.trim().length < 3) {
      return res.status(400).json({
        error: "Please enter a topic with at least 3 characters."
      });
    }

    const plan = await makeScript(topic.trim(), language, style);
    return res.json(plan);

  } catch (error) {
    console.error("Script generation error:", error);
    return res.status(500).json({
      error: error.message || "Script generation failed."
    });
  }
});

// -------------------- RENDER VIDEO ROUTE --------------------

app.post(
  "/api/render",
  upload.fields([
    { name: "narration", maxCount: 1 },
    { name: "music", maxCount: 1 }
  ]),
  async (req, res) => {
    const work = path.join(
      os.tmpdir(),
      "topic-video-" + crypto.randomUUID()
    );

    fs.mkdirSync(work, { recursive: true });

    try {
      const plan = JSON.parse(req.body.plan || "{}");
      const scenes = plan.scenes;

      if (!Array.isArray(scenes) || scenes.length !== 6) {
        return res.status(400).json({
          error: "Please create a six-scene plan first."
        });
      }

      const narration = req.files?.narration?.[0];
      const music = req.files?.music?.[0];
      const clipPaths = [];

      for (let i = 0; i < scenes.length; i++) {
        const found = await getClip(
          scenes[i].visual_query || plan.title || "cinematic background"
        );

        if (!found) {
          throw new Error(
            `No stock video found for scene ${i + 1}. Try editing its visual description.`
          );
        }

        const response = await fetch(found.url);

        if (!response.ok) {
          throw new Error("Could not download one of the selected clips.");
        }

        const clip = path.join(work, `source${i}.mp4`);
        fs.writeFileSync(
          clip,
          Buffer.from(await response.arrayBuffer())
        );

        const normalized = path.join(work, `scene${i}.mp4`);
        const caption = safeSrt(
          scenes[i].caption || scenes[i].narration
        );

        const srt = path.join(work, `scene${i}.srt`);

        fs.writeFileSync(
          srt,
          `1\n00:00:00,000 --> 00:00:15,000\n${caption}\n`
        );

        const subtitlePath = srt
          .replace(/\\/g, "/")
          .replace(/:/g, "\\:");

        await ffmpeg([
          "-y",
          "-i", clip,
          "-t", "15",
          "-vf",
          `scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=25,setsar=1,subtitles='${subtitlePath}':force_style='FontName=Arial,FontSize=22,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=100'`,
          "-an",
          "-c:v", "libx264",
          "-preset", "veryfast",
          "-pix_fmt", "yuv420p",
          normalized
        ]);

        clipPaths.push(normalized);
      }

      const concat = path.join(work, "concat.txt");

      fs.writeFileSync(
        concat,
        clipPaths.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join("\n")
      );

      const silent = path.join(work, "silent.mp4");

      await ffmpeg([
        "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", concat,
        "-t", "90",
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-pix_fmt", "yuv420p",
        silent
      ]);

      const id = crypto.randomUUID();
      const output = path.join(generatedDir, `${id}.mp4`);

      const inputs = ["-y", "-i", silent];

      if (narration) {
        const narrationPath = path.join(work, "narration");
        fs.writeFileSync(narrationPath, narration.buffer);
        inputs.push("-i", narrationPath);
      }

      if (music) {
        const musicPath = path.join(work, "music");
        fs.writeFileSync(musicPath, music.buffer);
        inputs.push("-stream_loop", "-1", "-i", musicPath);
      }

      if (narration && music) {
        await ffmpeg([
          ...inputs,
          "-filter_complex",
          "[1:a]apad,atrim=0:90,volume=1.0[voice];[2:a]volume=0.12,atrim=0:90[music];[voice][music]amix=inputs=2:duration=longest:dropout_transition=2[a]",
          "-map", "0:v",
          "-map", "[a]",
          "-t", "90",
          "-c:v", "copy",
          "-c:a", "aac",
          "-b:a", "160k",
          "-movflags", "+faststart",
          output
        ]);

      } else if (narration) {
        await ffmpeg([
          ...inputs,
          "-map", "0:v",
          "-map", "1:a",
          "-af", "apad,atrim=0:90",
          "-t", "90",
          "-c:v", "copy",
          "-c:a", "aac",
          "-b:a", "160k",
          "-movflags", "+faststart",
          output
        ]);

      } else if (music) {
        await ffmpeg([
          ...inputs,
          "-map", "0:v",
          "-map", "1:a",
          "-af", "volume=0.16,atrim=0:90",
          "-t", "90",
          "-c:v", "copy",
          "-c:a", "aac",
          "-b:a", "128k",
          "-movflags", "+faststart",
          output
        ]);

      } else {
        await ffmpeg([
          "-y",
          "-i", silent,
          "-c:v", "copy",
          "-an",
          "-movflags", "+faststart",
          output
        ]);
      }

      return res.json({
        url: `/videos/${id}.mp4`,
        title: plan.title || "Your video",
        note: `Rendered 90-second vertical video with captions${narration ? " and your voiceover" : ""}${music ? " and your music" : ""}.`
      });

    } catch (error) {
      console.error("Video rendering error:", error);
      return res.status(500).json({
        error: error.message || "Video rendering failed."
      });

    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
);

// -------------------- START SERVER --------------------

app.listen(PORT, () => {
  console.log(`AI Topic Video Studio running on port ${PORT}`);
});
