import express from "express";
import path from "path";
import https from "https";
import http from "http";
import fs from "fs";

const app = express();
const PORT = process.env.PORT || 3000;

// Keep the editor pages embeddable: YouTube must be allowed to render in the
// same document. FFmpeg has a single-thread fallback for these pages, so
// crossOriginIsolated is not required for the actual render/export flow.
app.use((req, res, next) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "web-share=(self)");
  const editorPage = req.path === "/" || req.path === "/index.html" || req.path === "/realtime.html";
  const userAgent = req.get("user-agent") || "";
  const isFirefox = /Firefox\/\d/i.test(userAgent);
  res.setHeader("Cross-Origin-Embedder-Policy", editorPage || isFirefox ? "unsafe-none" : "credentialless");
  next();
});

// Archivos estáticos
// El core single-thread de Firefox necesita conservar el runtime entre llamadas
// de ffmpeg.wasm; el wrapper 0.11.x no expone esa opción al cargar el core.
app.get("/ffmpeg-core-st.js", async (req, res) => {
  try {
    const upstream = await fetch("https://unpkg.com/@ffmpeg/core-st@0.11.1/dist/ffmpeg-core.js");
    if (!upstream.ok) throw new Error(`upstream ${upstream.status}`);
    const source = (await upstream.text()).replace("var noExitRuntime;", "var noExitRuntime=true;");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.type("application/javascript").send(source);
  } catch (error) {
    res.status(502).type("text/plain").send(`No se pudo cargar FFmpeg single-thread: ${error.message}`);
  }
});

app.get("/ffmpeg-core-st.wasm", async (req, res) => {
  try {
    const upstream = await fetch("https://unpkg.com/@ffmpeg/core-st@0.11.1/dist/ffmpeg-core.wasm");
    if (!upstream.ok) throw new Error(`upstream ${upstream.status}`);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.type("application/wasm").send(Buffer.from(await upstream.arrayBuffer()));
  } catch (error) {
    res.status(502).type("text/plain").send(`No se pudo cargar FFmpeg single-thread WASM: ${error.message}`);
  }
});

app.use(express.static(path.join(process.cwd(), "public")));

// Inicio de servidor local (cuando no está en entorno serverless de Vercel)
if (process.env.VERCEL !== "1" && !process.env.NOW_REGION && !process.env.AWS_LAMBDA_FUNCTION_NAME) {
  if (fs.existsSync("key.pem") && fs.existsSync("cert.pem")) {
    const sslOptions = {
      key: fs.readFileSync("key.pem"),
      cert: fs.readFileSync("cert.pem")
    };
    https.createServer(sslOptions, app).listen(PORT, "0.0.0.0", () => {
      console.log(`\n🐾 BARSALITSUNI VIDEO GENERATOR INICIADO`);
      console.log(`⚡ The Power of the Pudú • El Gatito del Final`);
      console.log(`💻 Local (HTTPS): https://localhost:${PORT}`);
      console.log(`📱 Celular: https://TU_IP_LOCAL:${PORT}`);
    });
  } else {
    http.createServer(app).listen(PORT, "0.0.0.0", () => {
      console.log(`\n🐾 BARSALITSUNI VIDEO GENERATOR INICIADO`);
      console.log(`💻 Local (HTTP): http://localhost:${PORT}`);
    });
  }
}

export default app;
